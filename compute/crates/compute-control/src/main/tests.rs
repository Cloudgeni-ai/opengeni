//! The binary's argument parsing and setup, tested without starting it.

use super::*;

#[test]
fn the_service_is_named_by_its_host_url_and_extra_names() {
    assert_eq!(
        host_names("https://control.example:8443", &["10.0.0.2".into()]).unwrap(),
        ["control.example", "10.0.0.2"]
    );
    assert_eq!(
        host_names("https://10.0.0.2:8443/", &["10.0.0.2".into()]).unwrap(),
        ["10.0.0.2"]
    );
    assert!(host_names("http://control.example:8443", &[]).is_err());
    assert!(host_names("control.example", &[]).is_err());
    // A trailing dot, in the URL or an extra name, is refused at start.
    let error = host_names("https://control.example.:8443", &[]).unwrap_err();
    assert!(format!("{error:#}").contains("trailing dot"), "{error:#}");
    let error = host_names("https://control.example:8443", &["extra.example.".into()]).unwrap_err();
    assert!(format!("{error:#}").contains("trailing dot"), "{error:#}");
}

#[test]
fn a_new_authority_issues_host_certificates_and_is_never_overwritten() {
    use rustls::pki_types::pem::PemObject as _;

    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join("authority");
    new_host_authority(&out, "test hosts").unwrap();
    assert!(new_host_authority(&out, "again").is_err());
    let authority = Authority::load(&out).unwrap();
    let key = rcgen::KeyPair::generate().unwrap();
    let csr = rcgen::CertificateParams::new(vec!["asked.example".to_owned()])
        .unwrap()
        .serialize_request(&key)
        .unwrap()
        .pem()
        .unwrap();
    let certificates = Certificates {
        authority: Arc::new(authority),
        identity: None,
        reserved: Vec::new(),
    };
    let issued = certificates
        .issue(
            "host-9",
            &csr,
            std::time::SystemTime::now(),
            authority::Proven::Certificate,
        )
        .unwrap();
    assert_eq!(issued.name, "host-9");
    let der =
        rustls::pki_types::CertificateDer::from_pem_slice(issued.certificate.as_bytes()).unwrap();
    authority::verify(
        &certificates.authority.roots(),
        &der,
        std::time::SystemTime::now(),
        "host-9",
    )
    .unwrap();
    assert!(
        authority::verify(
            &certificates.authority.roots(),
            &der,
            std::time::SystemTime::now(),
            "asked.example"
        )
        .is_err(),
        "never the name the request asks for"
    );
    let mode = |file: &str| {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::metadata(out.join(file))
            .unwrap()
            .permissions()
            .mode()
            & 0o777
    };
    assert_eq!(mode(authority::KEY_FILE), 0o600);
}

#[test]
fn a_password_given_apart_needs_no_quoting_in_quoted_settings() {
    // As the chart writes them: every value quoted, the password apart.
    let database = StoreArgs {
        database:
            r"host='db.example.com' port='5432' dbname='it\'s' user='compute' sslmode='disable'"
                .into(),
        database_password: Some(r"two words \ and ' quote".into()),
        database_ca: None,
        connections: 1,
    };
    let config = database_config(&database).unwrap();
    assert_eq!(config.get_dbname(), Some("it's"));
    assert_eq!(config.get_user(), Some("compute"));
    assert_eq!(
        config.get_password(),
        Some(&b"two words \\ and ' quote"[..])
    );
}

#[test]
fn a_database_that_requires_tls_gets_it_without_an_authority_named() {
    // As the chart writes the settings for a managed database. Without
    // TLS such a database refuses every connection, as staging's did
    // the nightly sweep, which was given no authority.
    let mode = |sslmode: &str| {
        database_config(&StoreArgs {
            database: format!(
                "host='db.example.com' port='5432' dbname='opengeni' user='compute' sslmode='{sslmode}'"
            ),
            database_password: None,
            database_ca: None,
            connections: 1,
        })
        .unwrap()
        .get_ssl_mode()
    };
    let ca = Path::new("/etc/compute/database-ca.crt");
    assert_eq!(database_trust(None, mode("require")), DatabaseTrust::System);
    assert_eq!(
        database_trust(Some(ca), mode("require")),
        DatabaseTrust::Authority(ca)
    );
    // A database on the same machine: no TLS unless an authority is
    // named, as before.
    assert_eq!(database_trust(None, mode("disable")), DatabaseTrust::None);
    assert_eq!(database_trust(None, mode("prefer")), DatabaseTrust::None);
    assert_eq!(
        database_trust(Some(ca), mode("prefer")),
        DatabaseTrust::Authority(ca)
    );
}

#[test]
fn every_command_that_opens_the_store_reads_how_to_reach_it_from_the_environment() {
    // A deployment sets these once, for the service and its jobs alike,
    // so no command may take one only as a flag (the sweep was given
    // the connection string but not the authority).
    use clap::CommandFactory as _;
    let cli = Cli::command();
    let mut opening = Vec::new();
    for command in cli.get_subcommands() {
        let argument = |id: &str| command.get_arguments().find(|a| a.get_id() == id);
        if argument("database").is_none() {
            continue;
        }
        opening.push(command.get_name().to_owned());
        for (id, env) in [
            ("database", "COMPUTE_CONTROL_DATABASE"),
            ("database_password", "COMPUTE_CONTROL_DATABASE_PASSWORD"),
            ("database_ca", "COMPUTE_CONTROL_DATABASE_CA"),
        ] {
            assert_eq!(
                argument(id).and_then(clap::Arg::get_env),
                Some(std::ffi::OsStr::new(env)),
                "{} {id}",
                command.get_name()
            );
        }
    }
    assert_eq!(opening, ["serve", "add-key", "sweep", "copy-archive"]);
}

/// A credentials file is read only when Google Cloud is used: a
/// service with another cloud's archive and no group starts though the
/// file it inherited is missing, as it did before federation.
#[test]
fn credentials_are_read_only_for_google_cloud() {
    use clap::Parser as _;
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("missing.json");
    let serve = |extra: &[&str]| {
        let mut argv = vec![
            "compute-control".to_owned(),
            "serve".to_owned(),
            "--database=memory".to_owned(),
            "--host-url=https://control.example:8443".to_owned(),
            format!("--host-authority={}", dir.path().display()),
            format!("--gcp-credentials={}", missing.display()),
        ];
        argv.extend(extra.iter().map(|arg| (*arg).to_owned()));
        let Command::Serve(serve) = Cli::try_parse_from(argv).unwrap().command else {
            unreachable!()
        };
        serve
    };
    for unused in [
        &[][..],
        &["--archive=s3://bucket/archive"][..],
        &["--archive=az://container/archive"][..],
    ] {
        assert!(serve(unused).federated().unwrap().is_none(), "{unused:?}");
    }
    for used in [
        &["--archive=gs://bucket/archive"][..],
        &["--gcp-group=projects/p/zones/z/instanceGroupManagers/hosts"][..],
    ] {
        assert!(serve(used).federated().is_err(), "{used:?}");
    }
}

/// Shrinking to the target is off unless asked for, and the other
/// `--scale-*` flags set the group's policy as they did.
#[test]
fn shrinking_to_the_target_is_off_unless_asked_for() {
    use clap::Parser as _;
    let dir = tempfile::tempdir().unwrap();
    let argv = |extra: &[&str]| {
        let mut argv = vec![
            "compute-control".to_owned(),
            "serve".to_owned(),
            "--database=memory".to_owned(),
            "--host-url=https://control.example:8443".to_owned(),
            format!("--host-authority={}", dir.path().display()),
            "--scale-host-memory-mib=29184".to_owned(),
            "--scale-min=1".to_owned(),
            "--scale-max=5".to_owned(),
        ];
        argv.extend(extra.iter().map(|arg| (*arg).to_owned()));
        argv
    };
    let policy = |extra: &[&str]| {
        let Command::Serve(serve) = Cli::try_parse_from(argv(extra)).unwrap().command else {
            unreachable!()
        };
        serve.scale_policy()
    };
    let by_default = policy(&[]);
    for (extra, enabled) in [(vec![], false), (vec!["--scale-windowed-shrink"], true)] {
        let Command::Serve(serve) = Cli::try_parse_from(argv(&extra)).unwrap().command else {
            unreachable!()
        };
        assert_eq!(serve.scale_windowed_shrink, enabled);
        assert_eq!(serve.scale_shrink_after_s, 1800);
        assert_eq!(serve.scale_policy(), by_default);
    }
    assert_eq!(
        by_default,
        ScalePolicy {
            spare_per_mille: 200,
            spare_largest: 2,
            largest_mib: 4096,
            largest_cpu_millis: 2000,
            host_memory_mib: 29_184,
            min_hosts: 1,
            max_hosts: 5,
            shrink_to_target: false,
        }
    );
    assert_eq!(
        policy(&["--scale-shrink-to-target"]),
        ScalePolicy {
            shrink_to_target: true,
            ..by_default
        }
    );
    // A switch, which takes no value.
    assert!(Cli::try_parse_from(argv(&["--scale-shrink-to-target=yes"])).is_err());
}

#[test]
fn a_template_may_name_the_disk_its_sandboxes_get() {
    let (id, template) = parse_template("base=base:2x1024").unwrap();
    assert_eq!((id.as_str(), template.disk), ("base", None));
    let (id, template) = parse_template("ci=runner:4x8192x65536").unwrap();
    assert_eq!(id, "ci");
    assert_eq!(
        (template.image.as_str(), template.vcpus, template.memory_mib),
        ("runner", 4, 8192)
    );
    assert_eq!(template.disk, Some(65536));
    for wrong in [
        "ci=runner:4x8192x0",
        "ci=runner:4x8192x99999999",
        "ci=runner:4x8192x1x2",
        "ci=runner:4",
    ] {
        assert!(parse_template(wrong).is_err(), "{wrong}");
    }
}

#[test]
fn a_template_may_guarantee_less_than_its_sandboxes_may_use() {
    let (_, template) = parse_template("ci=runner:8x24576x65536").unwrap();
    assert_eq!(
        (template.memory_request_mib, template.cpu_request_millis),
        (None, None)
    );
    let (_, template) =
        parse_template("ci=runner:8x24576x65536,memory-request=8192,cpu-request=2000").unwrap();
    assert_eq!(
        (template.memory_request_mib, template.cpu_request_millis),
        (Some(8192), Some(2000))
    );
    assert_eq!(template.disk, Some(65536));
    let config = template.config(compute_protocol::host::SleepConfig::default());
    assert_eq!(
        (config.memory_request(), config.cpu_request()),
        (8192, 2000)
    );
    let (_, template) = parse_template("small=base:2x1024,cpu-request=500").unwrap();
    assert_eq!(
        (
            template.disk,
            template.memory_request_mib,
            template.cpu_request_millis
        ),
        (None, None, Some(500))
    );
    for wrong in [
        // More guaranteed than the sandbox has.
        "ci=runner:8x8192,memory-request=16384",
        "ci=runner:2x1024,cpu-request=4000",
        "ci=runner:2x1024,memory-request=8",
        "ci=runner:2x1024,memory-request=512,memory-request=256",
        "ci=runner:2x1024,memory-request",
        "ci=runner:2x1024,memory-request=lots",
        "ci=runner:2x1024,disk=4096",
        "ci=runner:2x1024,",
    ] {
        assert!(parse_template(wrong).is_err(), "{wrong}");
    }
}
