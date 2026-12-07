;; SEAM KASM host-API probe (pallet-contracts, hand-written Wasm; ~0.5 KB so it fits the testnet budget).
;; Same host functions ink! 5.1.1 imports (seal0/seal1/seal2 names copied from the seam_flipper build).
;; Input: one command byte.
;;   0x01 flip   : value ^= 1, store, emit event (topic "SEAM-KASM-PROBE-FLIPPED", data [value]), return [value]
;;   0x02 setRev : store 0xAA, then return with REVERT flag      -> write must roll back
;;   0x03 setTrap: store 0xBB, then trap (unreachable)           -> write must roll back
;;   0x04 get    : return [value]
;;   0x05 terminate (owner only; others get REVERT [0x01])       -> deposit back to owner
;;   other       : REVERT [0x02]
(module
  (import "seal1" "get_storage" (func $get_storage (param i32 i32 i32 i32) (result i32)))
  (import "seal2" "set_storage" (func $set_storage (param i32 i32 i32 i32) (result i32)))
  (import "seal0" "input" (func $input (param i32 i32)))
  (import "seal0" "deposit_event" (func $deposit_event (param i32 i32 i32 i32)))
  (import "seal1" "terminate" (func $terminate (param i32)))
  (import "seal0" "seal_return" (func $seal_return (param i32 i32 i32)))
  (import "seal0" "caller" (func $caller (param i32 i32)))
  (import "env" "memory" (memory 1 1))
  ;; 0..32 value key (zeros); 32..64 owner key; 64 len scratch; 100 caller; 200 stored owner; 300 value;
  ;; 400 input; 500 topics (SCALE Vec<[u8;32]>, 1 topic); 600 event data; 700 error codes
  (data (i32.const 32) "\01")
  (data (i32.const 500) "\04SEAM-KASM-PROBE-FLIPPED\00\00\00\00\00\00\00\00\00")
  (data (i32.const 700) "\01\02")
  (func $load_value
    (i32.store (i32.const 64) (i32.const 1))
    (if (i32.ne (call $get_storage (i32.const 0) (i32.const 32) (i32.const 300) (i32.const 64)) (i32.const 0))
      (then (i32.store8 (i32.const 300) (i32.const 0)))))
  (func $store_value (param $v i32)
    (i32.store8 (i32.const 300) (local.get $v))
    (drop (call $set_storage (i32.const 0) (i32.const 32) (i32.const 300) (i32.const 1))))
  (func $load_caller
    (i32.store (i32.const 64) (i32.const 32))
    (call $caller (i32.const 100) (i32.const 64)))
  (func (export "deploy")
    (call $load_caller)
    (drop (call $set_storage (i32.const 32) (i32.const 32) (i32.const 100) (i32.const 32)))
    (call $store_value (i32.const 0)))
  (func (export "call") (local $cmd i32) (local $v i32)
    (i32.store (i32.const 64) (i32.const 32))
    (call $input (i32.const 400) (i32.const 64))
    (local.set $cmd (i32.load8_u (i32.const 400)))
    (call $load_value)
    (if (i32.eq (local.get $cmd) (i32.const 1)) (then
      (local.set $v (i32.xor (i32.load8_u (i32.const 300)) (i32.const 1)))
      (call $store_value (local.get $v))
      (i32.store8 (i32.const 600) (local.get $v))
      (call $deposit_event (i32.const 500) (i32.const 33) (i32.const 600) (i32.const 1))
      (call $seal_return (i32.const 0) (i32.const 300) (i32.const 1))))
    (if (i32.eq (local.get $cmd) (i32.const 2)) (then
      (call $store_value (i32.const 0xAA))
      (call $seal_return (i32.const 1) (i32.const 300) (i32.const 1))))
    (if (i32.eq (local.get $cmd) (i32.const 3)) (then
      (call $store_value (i32.const 0xBB))
      unreachable))
    (if (i32.eq (local.get $cmd) (i32.const 4)) (then
      (call $seal_return (i32.const 0) (i32.const 300) (i32.const 1))))
    (if (i32.eq (local.get $cmd) (i32.const 5)) (then
      (call $load_caller)
      (i32.store (i32.const 64) (i32.const 32))
      (drop (call $get_storage (i32.const 32) (i32.const 32) (i32.const 200) (i32.const 64)))
      (if (i32.and
            (i32.and (i64.eq (i64.load (i32.const 100)) (i64.load (i32.const 200))) (i64.eq (i64.load (i32.const 108)) (i64.load (i32.const 208))))
            (i32.and (i64.eq (i64.load (i32.const 116)) (i64.load (i32.const 216))) (i64.eq (i64.load (i32.const 124)) (i64.load (i32.const 224)))))
        (then (call $terminate (i32.const 100))))
      (call $seal_return (i32.const 1) (i32.const 700) (i32.const 1))))
    (call $seal_return (i32.const 1) (i32.const 701) (i32.const 1))))
