// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

interface IAsset {
    function transfer(address, uint256) external returns (bool);
    function transferFrom(address, address, uint256) external returns (bool);
}

/// @title SEAM P2P credit: readable REFERENCE implementation and ABI source of truth
/// @notice contracts/credit/SeamP2PCredit.yul is the size-minimised implementation deployed on Portaldot V3
/// (V3 charges a storage deposit of roughly 0.08 tPOT per byte of code). Both implementations expose the same ABI
/// and are run through the same behavioural test suite (packages/credit/test/credit.test.ts).
///
/// Isolated, fixed-term, fixed-interest loans between one lender and one borrower, settled in Portaldot
/// Assets-pallet tokens through the Revive ERC-20 precompile (address = assetId(4 bytes) ++ 12 zero bytes ++
/// 0x00010000). Each loan escrows only its own assets. No pooled liquidity, no oracle, no price-based liquidation,
/// no admin, no pause, no upgrade path. At maturity + grace an unpaid loan defaults: the lender may claim that loan's
/// collateral and keeps partial repayments. A closed loan's amounts are wiped (Revive storage-deposit refund); its
/// parties and final state remain. NOT independently audited; test networks only.
contract SeamP2PCreditReference {
    /// Packed exactly like the Yul storage words w0..w4, so loan(id) returns identical raw words.
    struct Loan {
        address borrower;
        uint8 kind; // 0 borrower request (collateral escrowed), 1 lender offer (principal escrowed)
        uint8 state; // 1 Open, 2 Active, 3 Repaid, 4 Defaulted, 5 Cancelled
        uint40 startedAt;
        uint32 duration;
        address lender;
        uint40 openUntil;
        uint32 grace;
        address principalToken;
        uint96 principal;
        address collateralToken;
        uint96 collateral;
        uint128 interest; // fixed total, principal-token units
        uint128 repaid;
    }

    uint256 public loanCount;
    bool private locked;

    mapping(uint256 => Loan) private loans;

    /// action 1 Opened(value = kind), 2 Activated(value = maturity), 3 Repayment(value = amount, total = repaid
    /// so far), 4 Closed(value = final state). One event type keeps the deployed code (and its deposit) small.
    event LoanEvent(uint256 indexed id, address indexed actor, uint256 action, uint256 value, uint256 total);

    /// 1 bad terms, 2 wrong state, 3 not the party, 4 offer expired, 5 not yet claimable, 6 self-loan,
    /// 7 token call failed, 8 reentrancy, 9 not a test network, 10 bad call
    error Fail(uint256 code);

    constructor() {
        if (block.chainid != 31337 && block.chainid != 420420777) revert Fail(9);
    }

    modifier guarded() {
        if (locked) revert Fail(8);
        locked = true;
        _;
        locked = false;
    }

    function open(
        uint256 kind,
        address principalToken,
        uint256 principal,
        uint256 interest,
        address collateralToken,
        uint256 collateral,
        uint256 duration,
        uint256 grace,
        uint256 openUntil
    ) external guarded returns (uint256 id) {
        if (
            kind > 1 || !isAsset(principalToken) || !isAsset(collateralToken) || principalToken == collateralToken
                || principal == 0 || principal >= 2 ** 96 || collateral == 0 || collateral >= 2 ** 96
                || interest >= 2 ** 127 || duration < 60 || duration > 3650 days || grace > 30 days
                || openUntil <= block.timestamp || openUntil >= 2 ** 40
        ) revert Fail(1);
        id = ++loanCount;
        Loan storage l = loans[id];
        (l.kind, l.state, l.duration, l.grace, l.openUntil) =
            (uint8(kind), 1, uint32(duration), uint32(grace), uint40(openUntil));
        (l.principalToken, l.principal, l.collateralToken, l.collateral, l.interest) =
            (principalToken, uint96(principal), collateralToken, uint96(collateral), uint128(interest));
        emit LoanEvent(id, msg.sender, 1, kind, 0);
        if (kind == 0) {
            l.borrower = msg.sender;
            _move(collateralToken, msg.sender, address(this), collateral);
        } else {
            l.lender = msg.sender;
            _move(principalToken, msg.sender, address(this), principal);
        }
    }

    /// @notice Fill an open loan: a lender funds a request, or a borrower accepts an offer.
    function take(uint256 id) external guarded {
        Loan storage l = loans[id];
        if (l.state != 1) revert Fail(2);
        if (block.timestamp > l.openUntil) revert Fail(4);
        bool request = l.kind == 0;
        if (msg.sender == (request ? l.borrower : l.lender)) revert Fail(6);
        if (request) l.lender = msg.sender;
        else l.borrower = msg.sender;
        l.state = 2;
        l.startedAt = uint40(block.timestamp);
        emit LoanEvent(id, msg.sender, 2, block.timestamp + l.duration, 0);
        if (request) {
            _move(l.principalToken, msg.sender, l.borrower, l.principal);
        } else {
            _move(l.collateralToken, msg.sender, address(this), l.collateral);
            _move(l.principalToken, address(this), msg.sender, l.principal);
        }
    }

    /// @notice The creator withdraws an unfilled loan and gets its escrow back.
    function cancel(uint256 id) external guarded {
        Loan storage l = loans[id];
        if (l.state != 1) revert Fail(2);
        bool request = l.kind == 0;
        if (msg.sender != (request ? l.borrower : l.lender)) revert Fail(3);
        (address token, uint256 amount) = request ? (l.collateralToken, l.collateral) : (l.principalToken, l.principal);
        _close(id, l, 5);
        _move(token, address(this), msg.sender, amount);
    }

    /// @notice Anyone may repay; payment goes straight to the lender, capped at what is still due. Full repayment
    /// releases the collateral to the borrower. Allowed until the lender claims a default.
    function repay(uint256 id, uint256 amount) external guarded {
        Loan storage l = loans[id];
        if (l.state != 2) revert Fail(2);
        uint256 remaining = uint256(l.principal) + l.interest - l.repaid;
        if (amount > remaining) amount = remaining;
        if (amount == 0) revert Fail(1);
        l.repaid += uint128(amount);
        emit LoanEvent(id, msg.sender, 3, amount, l.repaid);
        (address lender, address pt, address ct, uint256 c, address b) =
            (l.lender, l.principalToken, l.collateralToken, l.collateral, l.borrower);
        if (amount == remaining) _close(id, l, 3);
        _move(pt, msg.sender, lender, amount);
        if (amount == remaining) _move(ct, address(this), b, c);
    }

    /// @notice After maturity plus grace, the lender of an unpaid loan takes that loan's collateral.
    function claim(uint256 id) external guarded {
        Loan storage l = loans[id];
        if (l.state != 2) revert Fail(2);
        if (msg.sender != l.lender) revert Fail(3);
        if (block.timestamp <= uint256(l.startedAt) + l.duration + l.grace) revert Fail(5);
        (address ct, uint256 c) = (l.collateralToken, l.collateral);
        _close(id, l, 4);
        _move(ct, address(this), msg.sender, c);
    }

    /// @notice Raw packed storage words w0..w4 of a loan (decoded off-chain by @seam/credit).
    function loan(uint256 id) external view returns (bytes32[5] memory w) {
        Loan storage l = loans[id];
        assembly {
            for { let k := 0 } lt(k, 5) { k := add(k, 1) } { mstore(add(w, shl(5, k)), sload(add(l.slot, k))) }
        }
    }

    /// True for a Revive Assets-pallet ERC-20 precompile address.
    function isAsset(address a) internal pure returns (bool) {
        return uint128(uint160(a)) == 0x10000;
    }

    function _close(uint256 id, Loan storage l, uint8 state) private {
        (l.principalToken, l.collateralToken) = (address(0), address(0));
        (l.principal, l.collateral, l.interest, l.repaid) = (0, 0, 0, 0);
        l.state = state;
        emit LoanEvent(id, msg.sender, 4, state, 0);
    }

    function _move(address token, address from, address to, uint256 amount) private {
        (bool ok, bytes memory ret) = from == address(this)
            ? token.call(abi.encodeCall(IAsset.transfer, (to, amount)))
            : token.call(abi.encodeCall(IAsset.transferFrom, (from, to, amount)));
        if (!ok || (ret.length != 0 && (ret.length != 32 || abi.decode(ret, (uint256)) != 1))) revert Fail(7);
    }
}
