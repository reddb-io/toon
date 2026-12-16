use std::env;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    // Unoptimized MSVC frames can exhaust the default main-thread stack
    // before the evaluator reaches its 500-level limit. Reserve enough for
    // the same diagnostic as release builds, only in the tq executable.
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
        && env::var("OPT_LEVEL").as_deref() == Ok("0")
    {
        println!("cargo:rustc-link-arg-bin=tq=/STACK:16777216");
    }
}
