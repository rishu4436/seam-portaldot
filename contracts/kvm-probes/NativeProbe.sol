// SEAM probe contract for the Portaldot KVM runtime precompiles (guide chapter 6). Used ONLY through eth_call with a
// state-override (code at a scratch address): it is never deployed and never holds funds.
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

address constant SYSTEM_ADDR = 0x0000000000000000000000000000000000000900;
address constant STORAGE_ADDR = 0x0000000000000000000000000000000000000901;

interface ISystem {
    function callerIsOrigin() external view returns (bool);
    function callerIsRoot() external view returns (bool);
    function ownCodeHash() external view returns (bytes32);
    function weightLeft() external view returns (uint64 refTime, uint64 proofSize);
    function minimumBalance() external view returns (uint256);
    function toAccountId(address input) external view returns (bytes memory);
}

interface IStorage {
    function containsStorage(uint32 flags, bool isFixedKey, bytes memory key) external view returns (bool, uint256);
    function takeStorage(uint32 flags, bool isFixedKey, bytes memory key) external returns (bytes memory);
}

contract NativeProbe {
    uint256 public value; // slot 0

    /// System calls made FROM a contract (so caller != origin).
    function viaContract() external view returns (bool isOrigin, bool isRoot, bytes32 codeHash, uint64 refTime, uint64 proofSize, uint256 ed) {
        ISystem s = ISystem(SYSTEM_ADDR);
        isOrigin = s.callerIsOrigin();
        isRoot = s.callerIsRoot();
        codeHash = s.ownCodeHash();
        (refTime, proofSize) = s.weightLeft();
        ed = s.minimumBalance();
    }

    /// One level deeper: EOA -> this -> target.viaContract() -> System. The target's caller is a contract here.
    function relayIsOrigin(address target) external view returns (bool) {
        (bool isOrigin, , , , , ) = NativeProbe(target).viaContract();
        return isOrigin;
    }

    /// Storage precompile: write slot 0 in this call, then ask the precompile about it with delegatecall
    /// (the guide's required form) and with a plain call (expected to fail).
    function storageProbe(uint256 v) external returns (bool delegOk, bool contained, uint256 len, bool plainOk, bool takeOk, bytes memory taken, uint256 afterTake) {
        value = v;
        bytes memory key = abi.encodePacked(bytes32(0));
        (bool ok1, bytes memory r1) = STORAGE_ADDR.delegatecall(abi.encodeCall(IStorage.containsStorage, (0, true, key)));
        delegOk = ok1;
        if (ok1 && r1.length >= 64) (contained, len) = abi.decode(r1, (bool, uint256));
        (bool ok2, ) = STORAGE_ADDR.call(abi.encodeCall(IStorage.containsStorage, (0, true, key)));
        plainOk = ok2;
        (bool ok3, bytes memory r3) = STORAGE_ADDR.delegatecall(abi.encodeCall(IStorage.takeStorage, (0, true, key)));
        takeOk = ok3;
        if (ok3 && r3.length >= 64) taken = abi.decode(r3, (bytes));
        afterTake = value;
    }

    /// Native value semantics inside the VM (wei units, 18 decimals).
    function selfBalance() external view returns (uint256) { return address(this).balance; }
}
