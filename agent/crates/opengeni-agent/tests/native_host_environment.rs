//! Chrome starts the native host with the environment of whatever started
//! Chrome. An automation tool that launched Chrome with a cleared environment
//! must not leave the host unable to find the agent's config directory.

use std::process::Command;

#[test]
fn native_host_finds_the_config_directory_without_home_variables() {
    let mut command = Command::new(env!("CARGO_BIN_EXE_opengeni-agent"));
    command
        .arg("chrome-extension://phpmmcbeelfkcinjfbbggegjdcdmnnch/")
        .env_clear();
    // Windows cannot start a process without its system directory.
    for name in ["SystemRoot", "windir"] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    let output = command.output().expect("run the native host");
    // The host answers Chrome with one length-prefixed message saying why no
    // agent is reachable; a test machine runs none.
    let message = String::from_utf8_lossy(&output.stdout);
    assert!(
        !message.contains("could not resolve a config directory"),
        "the host lost the account home: {message}"
    );
    assert!(
        message.contains("agent"),
        "unexpected host answer: {message}"
    );
}
