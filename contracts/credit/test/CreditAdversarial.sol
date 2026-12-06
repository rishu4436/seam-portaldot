// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// Test-only tokens. Their runtime code is placed at Assets-precompile-shaped addresses on a local Anvil chain
/// (anvil_setCode); they are never deployed to a network.

/// Plain ERC-20 stand-in for a Portaldot Assets-pallet precompile.
contract MockAsset {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    function mint(address to, uint256 v) external { balanceOf[to] += v; }
    function approve(address s, uint256 v) external returns (bool) { allowance[msg.sender][s] = v; return true; }
    function transfer(address to, uint256 v) external returns (bool) { _move(msg.sender, to, v); return true; }
    function transferFrom(address f, address to, uint256 v) external returns (bool) {
        require(allowance[f][msg.sender] >= v, "ALLOWANCE");
        allowance[f][msg.sender] -= v;
        _move(f, to, v);
        return true;
    }
    function _move(address f, address to, uint256 v) internal virtual {
        require(balanceOf[f] >= v, "BALANCE");
        balanceOf[f] -= v;
        balanceOf[to] += v;
    }
}

/// Returns false instead of reverting on failure (must be treated as failure).
contract FalseReturningAsset is MockAsset {
    bool public broken;
    function breakIt() external { broken = true; }
    function _move(address f, address to, uint256 v) internal override {
        if (broken) {
            assembly { mstore(0, 0) return(0, 32) }
        }
        super._move(f, to, v);
    }
}

interface ICredit {
    function cancel(uint256 id) external;
    function repay(uint256 id, uint256 amount) external;
    function open(uint256, address, uint256, uint256, address, uint256, uint256, uint256, uint256) external returns (uint256);
}

/// Calls back into the credit contract during a transfer to attempt reentrancy.
contract ReentrantAsset is MockAsset {
    address public target;
    uint256 public loanId;
    bool public armed;
    bool public reentered;
    function arm(address t, uint256 id) external { target = t; loanId = id; armed = true; }
    function openAsSelf(address credit, address principalToken, uint256 amount) external returns (uint256) {
        balanceOf[address(this)] += amount;
        allowance[address(this)][credit] = amount;
        return ICredit(credit).open(0, principalToken, 1, 0, address(this), amount, 60, 0, block.timestamp + 3600);
    }
    function poke() external { _hook(); }
    function _hook() private {
        if (!armed) return;
        armed = false;
        try ICredit(target).cancel(loanId) { reentered = true; } catch {}
    }
    function _move(address f, address to, uint256 v) internal override {
        _hook();
        super._move(f, to, v);
    }
}
