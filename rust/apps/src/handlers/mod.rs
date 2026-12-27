//! Ports of the `apps/agents/*/agent.ts` request handlers. Each module mirrors
//! one agent's default export: `agent({ request, pollinations })`.
//!
//! A handler returns `Err` where the TypeScript version throws, and `Ok` with
//! the response it would return.

pub mod cerberus;
pub mod frugal;
pub mod jev_context_trimmer;
pub mod nomic_player;
pub mod polyrouter;
pub mod pr_review_fixer;
pub mod prism_code_review_router;
pub mod tiered_health_router;
pub mod triage_router;

#[cfg(test)]
pub mod testing {
    use super::super::http::{Pollinations, RequestInit, Response};
    use std::cell::RefCell;

    /// One recorded upstream call.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct RecordedCall {
        pub path: String,
        pub init: Option<RequestInit>,
    }

    /// A pollinations mock: every call is recorded and the handler closure
    /// decides the response.
    pub struct MockPollinations {
        pub calls: RefCell<Vec<RecordedCall>>,
        handler: Box<dyn Fn(&str, Option<&RequestInit>) -> Result<Response, String>>,
    }

    impl MockPollinations {
        pub fn new(
            handler: impl Fn(&str, Option<&RequestInit>) -> Result<Response, String> + 'static,
        ) -> Self {
            Self {
                calls: RefCell::new(Vec::new()),
                handler: Box::new(handler),
            }
        }

        pub fn recorded(&self) -> Vec<RecordedCall> {
            self.calls.borrow().clone()
        }
    }

    impl Pollinations for MockPollinations {
        fn call(&self, path: &str, init: Option<RequestInit>) -> Result<Response, String> {
            self.calls.borrow_mut().push(RecordedCall {
                path: path.to_string(),
                init: init.clone(),
            });
            (self.handler)(path, init.as_ref())
        }
    }
}
