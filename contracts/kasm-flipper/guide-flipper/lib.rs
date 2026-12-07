#![cfg_attr(not(feature = "std"), no_std, no_main)]

#[ink::contract]
mod flipper {
    /// Contract storage structure
    #[ink(storage)]
    pub struct Flipper {
        value: bool,
    }

    impl Flipper {
        /// Constructor: initialize the contract state
        #[ink(constructor)]
        pub fn new(init_value: bool) -> Self {
            Self {
                value: init_value,
            }
        }

        /// Read the current state
        #[ink(message)]
        pub fn get(&self) -> bool {
            self.value
        }

        /// Flip the current state
        #[ink(message)]
        pub fn flip(&mut self) {
            self.value = !self.value;
        }

        /// Set the state
        #[ink(message)]
        pub fn set(&mut self, new_value: bool) {
            self.value = new_value;
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[ink::test]
        fn default_works() {
            let contract = Flipper::new(false);
            assert_eq!(contract.get(), false);
        }

        #[ink::test]
        fn it_can_flip() {
            let mut contract = Flipper::new(false);

            contract.flip();

            assert_eq!(contract.get(), true);
        }

        #[ink::test]
        fn it_can_set() {
            let mut contract = Flipper::new(false);

            contract.set(true);

            assert_eq!(contract.get(), true);
        }
    }
}
