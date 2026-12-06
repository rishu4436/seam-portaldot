/// SEAM P2P credit, size-minimised implementation deployed on Portaldot V3 (Revive EVM).
/// Behaviour and ABI are those of contracts/credit/reference/SeamP2PCreditReference.sol; both run through the same
/// test suite. Read that file for the specification. NOT independently audited; test networks only.
///
/// Storage: slot 0 = loanCount | (reentrancy lock << 255). Loan `id` (>= 1) uses slots 8*id .. 8*id+4:
///   w0 borrower | kind << 160 | state << 168 | startedAt << 176 (40 bits) | duration << 216 (32 bits)
///   w1 lender | openUntil << 160 (40 bits) | grace << 200 (32 bits)
///   w2 principalToken | principal << 160 (96 bits)
///   w3 collateralToken | collateral << 160 (96 bits)
///   w4 interest (128 bits, < 2^127 so principal + interest fits) | repaid << 128 (128 bits)
/// Closing a loan zeroes w2..w4 (Revive storage-deposit refund) and keeps w0/w1.
object "SeamP2PCredit" {
  code {
    // 31337 local Anvil, 420420777 Portaldot V3 testnet
    if iszero(or(eq(chainid(), 31337), eq(chainid(), 420420777))) { fail(9) }
    datacopy(0, dataoffset("runtime"), datasize("runtime"))
    return(0, datasize("runtime"))
    function fail(c) {
      mstore(0, shl(224, 0x123de414))
      mstore(4, c)
      revert(0, 36)
    }
  }
  object "runtime" {
    code {
      if callvalue() { revert(0, 0) }
      let sel := shr(224, calldataload(0))
      switch sel
      case 0xce63094d { // loanCount()
        mstore(0, count(sload(0)))
        return(0, 32)
      }
      case 0x365a5306 { // loan(uint256) -> bytes32[5] raw packed words (layout above)
        let b := base(calldataload(4))
        for { let k := 0 } lt(k, 5) { k := add(k, 1) } { mstore(shl(5, k), sload(add(b, k))) }
        return(0, 160)
      }
      default {
        // state-changing entry points share the reentrancy lock
        let s0 := sload(0)
        if shr(255, s0) { fail(8) }
        sstore(0, or(s0, shl(255, 1)))
        let ret := 0
        switch sel
        case 0x4d371af2 { ret := open() }
        case 0x4fd9efc4 { take(calldataload(4)) }
        case 0x40e58ee5 { cancel(calldataload(4)) }
        case 0xd8aed145 { repay(calldataload(4), calldataload(36)) }
        case 0x379607f5 { claim(calldataload(4)) }
        default { revert(0, 0) }
        sstore(0, count(sload(0)))
        if ret { mstore(0, ret) return(0, 32) }
        return(0, 0)
      }

      function open() -> id {
        let kind := calldataload(4)
        let pt := calldataload(36)
        let p := calldataload(68)
        let i := calldataload(100)
        let ct := calldataload(132)
        let c := calldataload(164)
        let d := calldataload(196)
        let g := calldataload(228)
        let ou := calldataload(260)
        if or(or(or(gt(kind, 1), iszero(isAsset(pt))), or(iszero(isAsset(ct)), eq(pt, ct))),
              or(or(or(iszero(p), shr(96, p)), or(iszero(c), shr(96, c))),
                 or(or(shr(127, i), lt(d, 60)), or(or(gt(d, 315360000), gt(g, 2592000)),
                    or(iszero(gt(ou, timestamp())), shr(40, ou)))))) { fail(1) }
        id := add(count(sload(0)), 1)
        sstore(0, or(id, shl(255, 1)))
        let b := base(id)
        let party := caller()
        // kind 0: creator is the borrower; kind 1: creator is the lender
        sstore(b, or(mul(iszero(kind), party), or(shl(160, kind), or(shl(168, 1), shl(216, d)))))
        sstore(add(b, 1), or(mul(kind, party), or(shl(160, ou), shl(200, g))))
        sstore(add(b, 2), or(pt, shl(160, p)))
        sstore(add(b, 3), or(ct, shl(160, c)))
        sstore(add(b, 4), i)
        emitEvent(id, party, 1, kind, 0)
        switch kind
        case 0 { move(ct, party, address(), c) }
        default { move(pt, party, address(), p) }
      }

      function take(id) {
        let b := base(id)
        let w0 := sload(b)
        let w1 := sload(add(b, 1))
        if iszero(eq(and(shr(168, w0), 0xff), 1)) { fail(2) }
        if gt(timestamp(), and(shr(160, w1), 0xffffffffff)) { fail(4) }
        let request := iszero(and(shr(160, w0), 0xff))
        let w2 := sload(add(b, 2))
        let w3 := sload(add(b, 3))
        let me := caller()
        switch request
        case 1 {
          if eq(me, addr(w0)) { fail(6) }
          w1 := or(shl(160, shr(160, w1)), me)
        }
        default {
          if eq(me, addr(w1)) { fail(6) }
          w0 := or(shl(160, shr(160, w0)), me)
        }
        // state := 2, startedAt := now
        w0 := or(and(w0, not(shl(168, 0xffffffffffff))), or(shl(168, 2), shl(176, timestamp())))
        sstore(b, w0)
        sstore(add(b, 1), w1)
        emitEvent(id, me, 2, add(timestamp(), shr(216, w0)), 0)
        switch request
        case 1 { move(addr(w2), me, addr(w0), shr(160, w2)) }
        default {
          move(addr(w3), me, address(), shr(160, w3))
          move(addr(w2), address(), me, shr(160, w2))
        }
      }

      function cancel(id) {
        let b := base(id)
        let w0 := sload(b)
        if iszero(eq(and(shr(168, w0), 0xff), 1)) { fail(2) }
        let request := iszero(and(shr(160, w0), 0xff))
        let creator := addr(w0)
        let w := sload(add(b, 3))
        if iszero(request) {
          creator := addr(sload(add(b, 1)))
          w := sload(add(b, 2))
        }
        if iszero(eq(caller(), creator)) { fail(3) }
        close(id, b, w0, 5)
        move(addr(w), address(), caller(), shr(160, w))
      }

      function repay(id, amount) {
        let b := base(id)
        let w0 := sload(b)
        if iszero(eq(and(shr(168, w0), 0xff), 2)) { fail(2) }
        let w2 := sload(add(b, 2))
        let w3 := sload(add(b, 3))
        let w4 := sload(add(b, 4))
        let repaid := shr(128, w4)
        // principal < 2^96 and interest < 2^128, so no overflow; repaid <= principal + interest always
        let remaining := sub(add(shr(160, w2), low128(w4)), repaid)
        if gt(amount, remaining) { amount := remaining }
        if iszero(amount) { fail(1) }
        repaid := add(repaid, amount)
        sstore(add(b, 4), or(low128(w4), shl(128, repaid)))
        emitEvent(id, caller(), 3, amount, repaid)
        let full := eq(amount, remaining)
        if full { close(id, b, w0, 3) }
        move(addr(w2), caller(), addr(sload(add(b, 1))), amount)
        if full { move(addr(w3), address(), addr(w0), shr(160, w3)) }
      }

      function claim(id) {
        let b := base(id)
        let w0 := sload(b)
        let w1 := sload(add(b, 1))
        if iszero(eq(and(shr(168, w0), 0xff), 2)) { fail(2) }
        if iszero(eq(caller(), addr(w1))) { fail(3) }
        if iszero(gt(timestamp(), add(add(and(shr(176, w0), 0xffffffffff), shr(216, w0)), shr(200, w1)))) { fail(5) }
        let w3 := sload(add(b, 3))
        close(id, b, w0, 4)
        move(addr(w3), address(), caller(), shr(160, w3))
      }

      function close(id, b, w0, state) {
        sstore(b, or(and(w0, not(shl(168, 0xff))), shl(168, state)))
        sstore(add(b, 2), 0)
        sstore(add(b, 3), 0)
        sstore(add(b, 4), 0)
        emitEvent(id, caller(), 4, state, 0)
      }

      // transfer when from == this, else transferFrom; the token must return true or nothing.
      function move(token, from, to, amount) {
        let ok := 0
        switch eq(from, address())
        case 1 {
          mstore(0, shl(224, 0xa9059cbb))
          mstore(4, to)
          mstore(36, amount)
          ok := call(gas(), token, 0, 0, 68, 0, 32)
        }
        default {
          mstore(0, shl(224, 0x23b872dd))
          mstore(4, from)
          mstore(36, to)
          mstore(68, amount)
          ok := call(gas(), token, 0, 0, 100, 0, 32)
        }
        let rs := returndatasize()
        if iszero(and(ok, or(iszero(rs), and(eq(rs, 32), eq(mload(0), 1))))) { fail(7) }
      }

      function emitEvent(id, actor, action, value, total) {
        mstore(0, action)
        mstore(32, value)
        mstore(64, total)
        log3(0, 96, 0xc7796e544b3a8dd3ca1ffe9c6736a1e1e2006f3d5b51ac901da3627612de5129, id, actor)
      }
      function isAsset(a) -> r {
        r := and(iszero(shr(160, a)), eq(low128(a), 0x10000))
      }
      function base(id) -> b { b := shl(3, id) }
      function addr(w) -> a { a := shr(96, shl(96, w)) }
      function low128(w) -> a { a := shr(128, shl(128, w)) }
      function count(w) -> a { a := shr(1, shl(1, w)) }
      function fail(c) {
        mstore(0, shl(224, 0x123de414))
        mstore(4, c)
        revert(0, 36)
      }
    }
  }
}
