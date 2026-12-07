// Verbatim sample from the Portaldot KVM guide, chapter 1 ("Sample Contract"). Baseline: solc 0.8.24, optimizer runs 200.
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

contract Counter {
    uint256 public number;
    address public immutable owner;

    event NumberChanged(address indexed by, uint256 newValue);

    constructor(uint256 initial) {
        owner = msg.sender;
        number = initial;
    }

    function increment() external {
        number += 1;
        emit NumberChanged(msg.sender, number);
    }

    function setNumber(uint256 n) external {
        number = n;
        emit NumberChanged(msg.sender, n);
    }
}
