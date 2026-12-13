// SEAM deposit probe (small). The guide Counter plus a unique constant so the code hash has never been on chain.
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

contract DepositProbeSmall {
    uint256 public constant SEAM_SALT = 1797154054;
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
}
