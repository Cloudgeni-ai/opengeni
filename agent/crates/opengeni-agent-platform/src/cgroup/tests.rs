use super::*;

#[test]
fn parses_only_valid_kernel_oom_adjustments() {
    assert_eq!(parse_oom_score_adj("-200\n"), Some(-200));
    assert_eq!(parse_oom_score_adj("1000"), Some(1000));
    assert_eq!(parse_oom_score_adj("1001"), None);
    assert_eq!(parse_oom_score_adj("invalid"), None);
}

#[test]
fn unprotected_supervisors_give_commands_the_largest_oom_bias() {
    assert_eq!(exec_oom_score_adj_for_supervisor(-1000), 0);
    assert_eq!(exec_oom_score_adj_for_supervisor(-100), 0);
    assert_eq!(exec_oom_score_adj_for_supervisor(-1), 0);
    assert_eq!(exec_oom_score_adj_for_supervisor(0), 1000);
    assert_eq!(exec_oom_score_adj_for_supervisor(1), 1000);
    assert_eq!(exec_oom_score_adj_for_supervisor(200), 1000);
    assert_eq!(exec_oom_score_adj_for_supervisor(1000), 1000);
}

/// The kernel's victim ranking (`oom_badness`): resident pages plus
/// `oom_score_adj` thousandths of the pages being exhausted.
fn kernel_badness(resident_pages: i64, oom_score_adj: i64, total_pages: i64) -> i64 {
    resident_pages + oom_score_adj * (total_pages / 1000)
}

/// An unprotected supervisor with a few hundred MiB of resident binary must
/// never outrank even the smallest command it runs, in a small container or
/// a large host. One point of preference (the earlier `supervisor + 1`) lost
/// to the supervisor's footprint in exactly this case.
#[test]
fn every_command_outranks_an_unprotected_supervisor_as_an_oom_victim() {
    const MIB: i64 = 256; // 4 KiB pages
    let supervisor_resident = 240 * MIB;
    let command_resident = MIB;
    for total in [512 * MIB, 8 * 1024 * MIB, 256 * 1024 * MIB] {
        for supervisor in [0, 100, 500] {
            let command = i64::from(exec_oom_score_adj_for_supervisor(supervisor));
            assert!(
                kernel_badness(command_resident, command, total)
                    > kernel_badness(supervisor_resident, i64::from(supervisor), total),
                "supervisor {supervisor} in {total} pages"
            );
        }
    }
    // The one-point preference does not survive the supervisor's footprint.
    let eight_gib = 8 * 1024 * MIB;
    assert!(
        kernel_badness(command_resident, 1, eight_gib)
            < kernel_badness(supervisor_resident, 0, eight_gib)
    );
}

#[test]
fn parses_the_unified_line_from_a_hybrid_proc_cgroup() {
    // A hybrid host lists v1 controllers then the `0::` unified line last.
    let contents = "\
12:pids:/user.slice
1:name=systemd:/user.slice/session-3.scope
0::/user.slice/user-1000.slice/user@1000.service/app.slice/opengeni-agent.service
";
    assert_eq!(
        parse_unified_cgroup_path(contents).as_deref(),
        Some("/user.slice/user-1000.slice/user@1000.service/app.slice/opengeni-agent.service")
    );
}

#[test]
fn parses_a_pure_v2_proc_cgroup() {
    assert_eq!(
        parse_unified_cgroup_path("0::/system.slice/opengeni-agent.service\n").as_deref(),
        Some("/system.slice/opengeni-agent.service")
    );
}

#[test]
fn no_unified_line_is_none() {
    // A pure cgroup v1 host has no `0::` line.
    assert!(parse_unified_cgroup_path("3:memory:/foo\n1:name=systemd:/bar\n").is_none());
    // An empty unified path (the root, but reported blank) is not a service.
    assert!(parse_unified_cgroup_path("0::\n").is_none());
}

#[test]
fn service_dir_joins_mount_and_absolute_unified_path() {
    let dir = service_cgroup_dir(
        Path::new("/sys/fs/cgroup"),
        "/system.slice/opengeni-agent.service",
    );
    assert_eq!(
        dir,
        PathBuf::from("/sys/fs/cgroup/system.slice/opengeni-agent.service")
    );
}

#[cfg(target_os = "linux")]
#[test]
fn manager_owned_topology_requires_the_exact_supervisor_leaf() {
    let supervisor = Path::new("/sys/fs/cgroup/system.slice/opengeni-agent.service/supervisor");
    assert_eq!(
        manager_owned_service_dir(supervisor),
        Some(PathBuf::from(
            "/sys/fs/cgroup/system.slice/opengeni-agent.service"
        ))
    );
    assert_eq!(
        manager_owned_service_dir(Path::new(
            "/sys/fs/cgroup/system.slice/opengeni-agent.service"
        )),
        None
    );
    assert_eq!(
        manager_owned_service_dir(Path::new(
            "/sys/fs/cgroup/system.slice/opengeni-agent.service/supervisor-extra"
        )),
        None
    );
}

#[test]
fn controllers_contains_matches_whole_names_only() {
    assert!(controllers_contains("cpuset cpu io memory pids", "memory"));
    assert!(!controllers_contains("cpuset cpu io pids", "memory"));
    // A prefix/substring must not match a different controller name.
    assert!(!controllers_contains("memoryfoo", "memory"));
    assert!(controllers_contains("memory", "memory"));
}

#[test]
fn parses_cgroup_population_without_accepting_malformed_values() {
    assert_eq!(
        parse_cgroup_populated("populated 1\nfrozen 0\n"),
        Some(true)
    );
    assert_eq!(
        parse_cgroup_populated("populated 0\nfrozen 0\n"),
        Some(false)
    );
    assert_eq!(parse_cgroup_populated("populated 2\n"), None);
    assert_eq!(parse_cgroup_populated("populated 0 extra\n"), None);
    assert_eq!(parse_cgroup_populated("frozen 0\n"), None);
}

#[test]
fn finite_cgroup_policy_always_wins_over_unlimited_or_looser_policy() {
    assert_eq!(tighter_limit(None, None), None);
    assert_eq!(tighter_limit(Some(1024), None), Some(1024));
    assert_eq!(tighter_limit(None, Some(2048)), Some(2048));
    assert_eq!(tighter_limit(Some(2048), Some(1024)), Some(1024));
}

#[test]
fn explicit_policy_io_failures_are_not_misclassified_as_missing_commands() {
    let missing_controller = std::io::Error::from(std::io::ErrorKind::NotFound);
    let error = policy_enforcement_error("read back memory.max", &missing_controller);
    assert_eq!(error.kind(), std::io::ErrorKind::Other);
    assert!(error
        .to_string()
        .contains("explicit operation resource policy could not read back memory.max"));
}

#[test]
fn op_cgroup_names_are_unique_per_id() {
    assert_eq!(op_cgroup_name(0), "op-0");
    assert_eq!(op_cgroup_name(42), "op-42");
    assert_ne!(op_cgroup_name(1), op_cgroup_name(2));
}

#[cfg(target_os = "linux")]
#[test]
fn stale_operation_discovery_is_exact_and_advances_the_id_space() {
    let root = tempfile::tempdir().expect("temporary service cgroup shape");
    for name in ["supervisor", "op-not-an-id", "op-3-extra", "op-2", "op-7"] {
        std::fs::create_dir(root.path().join(name)).expect("create fixture directory");
    }
    std::fs::write(root.path().join("op-99-file"), "not a directory")
        .expect("create ignored fixture file");

    let (next, mut paths) = discover_operation_cgroups(root.path()).expect("discover stale leaves");
    paths.sort();
    assert_eq!(next, 8);
    assert_eq!(paths, [root.path().join("op-2"), root.path().join("op-7")]);
}

#[test]
fn config_from_env_accepts_explicit_limits_and_rejects_malformed_policy() {
    // Serialize the env mutation so parallel tests don't clobber the vars.
    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = ENV_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);

    std::env::remove_var(OP_MEMORY_MAX_ENV);
    std::env::remove_var(OP_MEMORY_HIGH_ENV);
    std::env::remove_var(OP_CPU_MAX_MILLICORES_ENV);
    let unset = OpCgroupConfig::from_env().expect("unset policy is valid");
    assert_eq!(unset.memory_max, None);
    assert_eq!(unset.memory_high, None);
    assert_eq!(unset.cpu_max_millicores, None);

    std::env::set_var(OP_MEMORY_MAX_ENV, "1073741824");
    std::env::set_var(OP_MEMORY_HIGH_ENV, "0"); // zero is "unset"
    std::env::set_var(OP_CPU_MAX_MILLICORES_ENV, "1750");
    let cfg = OpCgroupConfig::from_env().expect("numeric policy is valid");
    assert_eq!(cfg.memory_max, Some(1_073_741_824));
    assert_eq!(cfg.memory_high, None, "zero disables the limit");
    assert_eq!(cfg.cpu_max_millicores, Some(1750));

    std::env::set_var(OP_MEMORY_MAX_ENV, "not-a-number");
    assert_eq!(
        OpCgroupConfig::from_env(),
        Err(OpCgroupConfigError::InvalidByteCount {
            name: OP_MEMORY_MAX_ENV
        })
    );

    std::env::set_var(OP_MEMORY_MAX_ENV, "1024");
    std::env::set_var(OP_MEMORY_HIGH_ENV, "2048");
    assert_eq!(
        OpCgroupConfig::from_env(),
        Err(OpCgroupConfigError::MemoryHighExceedsMax {
            high: 2048,
            max: 1024
        })
    );

    std::env::remove_var(OP_MEMORY_MAX_ENV);
    std::env::remove_var(OP_MEMORY_HIGH_ENV);
    std::env::remove_var(OP_CPU_MAX_MILLICORES_ENV);
}

#[test]
fn per_connection_policy_can_only_tighten_local_policy() {
    let local = OpCgroupConfig::from_limits(Some(1_073_741_824), Some(805_306_368), Some(2_000))
        .expect("local policy");
    let requested = OpCgroupConfig::from_limits(Some(536_870_912), None, Some(3_000))
        .expect("requested policy");
    assert_eq!(
        local.tightened_by(requested),
        OpCgroupConfig {
            memory_max: Some(536_870_912),
            memory_high: Some(536_870_912),
            cpu_max_millicores: Some(2_000),
        }
    );

    let unlimited = OpCgroupConfig::default();
    assert_eq!(unlimited.tightened_by(unlimited), unlimited);
}

#[test]
fn wire_policy_rejects_zero_and_an_impossible_order() {
    assert_eq!(
        OpCgroupConfig::from_limits(Some(0), None, None),
        Err(OpCgroupConfigError::ZeroByteCount {
            setting: "memory.max",
        })
    );
    assert_eq!(
        OpCgroupConfig::from_limits(Some(1024), Some(2048), None),
        Err(OpCgroupConfigError::MemoryHighExceedsMax {
            high: 2048,
            max: 1024,
        })
    );
    assert_eq!(
        OpCgroupConfig::from_limits(None, None, Some(0)),
        Err(OpCgroupConfigError::ZeroCpuCount)
    );
}

#[test]
fn hard_ceiling_does_not_invent_a_soft_throttle() {
    let local = OpCgroupConfig::default();
    let requested =
        OpCgroupConfig::from_limits(Some(536_870_912), None, None).expect("requested policy");
    assert_eq!(
        local.tightened_by(requested),
        OpCgroupConfig {
            memory_max: Some(536_870_912),
            memory_high: None,
            cpu_max_millicores: None,
        }
    );
}

#[test]
fn cpu_max_parser_accepts_only_the_kernel_two_field_abi() {
    assert_eq!(
        parse_cpu_max("max 100000\n"),
        Some(CpuMax {
            quota: None,
            period: 100_000,
        })
    );
    assert_eq!(
        parse_cpu_max("25000 100000"),
        Some(CpuMax {
            quota: Some(25_000),
            period: 100_000,
        })
    );
    assert_eq!(parse_cpu_max("999 100000"), None);
    assert_eq!(parse_cpu_max("max 100000 extra"), None);
}

#[test]
fn exact_millicores_preserve_or_minimally_lengthen_the_kernel_period() {
    assert_eq!(
        exact_cpu_max(1, 100_000).expect("1m is exactly representable"),
        CpuMax {
            quota: Some(1_000),
            period: 1_000_000,
        }
    );
    assert_eq!(
        exact_cpu_max(9, 100_000).expect("9m is exactly representable"),
        CpuMax {
            quota: Some(1_008),
            period: 112_000,
        }
    );
    assert_eq!(
        exact_cpu_max(10, 100_000).expect("10m preserves the default period"),
        CpuMax {
            quota: Some(1_000),
            period: 100_000,
        }
    );
    assert_eq!(
        exact_cpu_max(500, 100_001).expect("odd period aligns upward exactly"),
        CpuMax {
            quota: Some(50_001),
            period: 100_002,
        }
    );
    assert_eq!(
        exact_cpu_max(u32::MAX, 100_000).expect("largest wire value fits"),
        CpuMax {
            quota: Some(429_496_729_500),
            period: 100_000,
        }
    );
    assert!(exact_cpu_max(0, 100_000).is_err());
    assert!(exact_cpu_max(1, 1_000_001).is_err());
}

#[test]
fn cpu_ratio_comparison_is_exact_across_periods_and_large_values() {
    let leaf = CpuMax {
        quota: Some(50_000),
        period: 100_000,
    };
    let tighter_ancestor = CpuMax {
        quota: Some(4_000),
        period: 10_000,
    };
    assert_eq!(
        tighter_cpu_max(leaf, Some(tighter_ancestor)),
        tighter_ancestor
    );
    let huge = CpuMax {
        quota: Some(u64::MAX),
        period: 1_000_000,
    };
    assert_eq!(tighter_cpu_max(huge, Some(leaf)), leaf);
}
