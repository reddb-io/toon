//! Library surface: the decoder options, the value accessors, and the corners of
//! the encoder and the error paths that the spec corpus does not reach on its own.

include!("api_parts/core_and_toonl.rs");
include!("api_parts/codec.rs");
include!("api_parts/cyclic.rs");

#[path = "api_parts/profiles.rs"]
mod profiles;
