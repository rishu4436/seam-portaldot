//! SEAM KASM probe contract: the Portaldot KASM guide's Flipper (ch. 1.2.2) with
//!  - `Flipped` event (topic: caller) so ContractEmitted decoding can be tested against ink! v5 signature topics,
//!  - `owner_set` (explicit access control, guide ch. 3.4.1) for the unauthorized-call probe,
//!  - owner-only `terminate` (guide ch. 3.6.5) so every deposit is recoverable after the probes,
//!  - `set_then_err` (returns Err after writing: ink! sets the revert flag, state must roll back) and
//!    `set_then_trap` (writes then traps) for error/rollback semantics on the live runtime (guide ch. 3.4.2, §37.5).
#![cfg_attr(not(feature = "std"), no_std, no_main)]

#[ink::contract]
mod seam_flipper {
    #[ink(storage)]
    pub struct SeamFlipper {
        value: bool,
        owner: AccountId,
    }

    #[ink(event)]
    pub struct Flipped {
        #[ink(topic)]
        by: AccountId,
        value: bool,
    }

    #[derive(Debug, PartialEq, Eq)]
    #[ink::scale_derive(Encode, Decode, TypeInfo)]
    pub enum Error {
        NotOwner,
        Refused,
    }

    impl SeamFlipper {
        #[ink(constructor)]
        pub fn new(init_value: bool) -> Self {
            Self { value: init_value, owner: Self::env().caller() }
        }

        #[ink(message)]
        pub fn get(&self) -> bool {
            self.value
        }

        #[ink(message)]
        pub fn flip(&mut self) {
            self.value = !self.value;
            self.env().emit_event(Flipped { by: self.env().caller(), value: self.value });
        }

        /// Writes, then returns Err. ink! 5 sets the revert flag for an Err result, so the write must not persist.
        #[ink(message)]
        pub fn set_then_err(&mut self, new_value: bool) -> Result<(), Error> {
            self.value = new_value;
            Err(Error::Refused)
        }

        /// Writes, then traps. The whole call must be rolled back.
        #[ink(message)]
        pub fn set_then_trap(&mut self, new_value: bool) {
            self.value = new_value;
            panic!()
        }

        /// Only the instantiating account may call this.
        #[ink(message)]
        pub fn owner_set(&mut self, new_value: bool) -> Result<(), Error> {
            if self.env().caller() != self.owner {
                return Err(Error::NotOwner);
            }
            self.value = new_value;
            Ok(())
        }

        /// Owner-only: removes the instance and returns its storage deposit (and the code-hash lockup) to the owner,
        /// so the code can then be removed with Contracts.remove_code and the upload deposit refunded too.
        #[ink(message)]
        pub fn terminate(&mut self) -> Result<(), Error> {
            if self.env().caller() != self.owner {
                return Err(Error::NotOwner);
            }
            self.env().terminate_contract(self.owner)
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[ink::test]
        fn default_works() {
            assert!(!SeamFlipper::new(false).get());
        }

        #[ink::test]
        fn it_can_flip_and_set() {
            let mut c = SeamFlipper::new(false);
            c.flip();
            assert!(c.get());
            c.flip();
            assert!(!c.get());
        }

        #[ink::test]
        fn owner_check() {
            let accounts = ink::env::test::default_accounts::<ink::env::DefaultEnvironment>();
            ink::env::test::set_caller::<ink::env::DefaultEnvironment>(accounts.alice);
            let mut c = SeamFlipper::new(false);
            assert_eq!(c.owner_set(true), Ok(()));
            ink::env::test::set_caller::<ink::env::DefaultEnvironment>(accounts.bob);
            assert_eq!(c.owner_set(false), Err(Error::NotOwner));
            assert!(c.get());
        }

        #[ink::test]
        fn err_result_is_err() {
            let mut c = SeamFlipper::new(false);
            assert_eq!(c.set_then_err(true), Err(Error::Refused));
        }
    }
}
