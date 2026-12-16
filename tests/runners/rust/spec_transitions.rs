use serde_json::Value as Json;
use std::path::Path;

// Shared with the JS runners until the spec and package pins move to 4.4.
pub fn apply(path: &Path, fixture: &mut Json) {
    if std::env::var("TOON_SPEC_BASELINE").as_deref() == Ok("4.1.1") {
        return;
    }
    let transitions: Vec<Json> =
        serde_json::from_str(include_str!("../../corpus/spec-transitions.json")).unwrap();
    for change in transitions {
        let file = change["file"].as_str().unwrap();
        if !path.ends_with(file) {
            continue;
        }
        let index = change["index"].as_u64().unwrap() as usize;
        let pinned = &change["pinned"];
        let candidate = &change["candidate"];
        let case = &mut fixture["tests"][index];
        assert_eq!(case, pinned, "stale spec transition: {file}[{index}]");
        assert_eq!(candidate["input"], pinned["input"]);
        assert_eq!(candidate["options"], pinned["options"]);
        assert_eq!(candidate["shouldError"], true);
        *case = candidate.clone();
    }
}
