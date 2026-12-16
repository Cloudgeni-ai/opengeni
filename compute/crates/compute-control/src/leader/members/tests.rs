use super::*;

#[tokio::test]
async fn losing_the_advisory_lock_stops_dispatch_during_a_blocked_scan() {
    let Ok(url) = std::env::var("COMPUTE_TEST_POSTGRES") else {
        return;
    };
    let (first, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls)
        .await
        .unwrap();
    let old = tokio::spawn(connection);
    let (second, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls)
        .await
        .unwrap();
    let new = tokio::spawn(connection);
    // A test-specific key: never touch the control-plane lock.
    let key = first
        .query_one("select pg_backend_pid()::bigint", &[])
        .await
        .unwrap()
        .get::<_, i64>(0);
    let lock = "select pg_try_advisory_lock($1)";
    assert!(
        first
            .query_one(lock, &[&key])
            .await
            .unwrap()
            .get::<_, bool>(0)
    );
    assert!(
        !second
            .query_one(lock, &[&key])
            .await
            .unwrap()
            .get::<_, bool>(0)
    );
    let (tx, rx) = watch::channel(Vec::new());
    let (events, mut seen) = tokio::sync::mpsc::unbounded_channel();
    let worker = tokio::spawn(async move {
        let scan = async move {
            tx.send_replace((0..4).map(member).collect());
            std::future::pending::<()>().await;
        };
        tokio::select! {
            () = scan => unreachable!(),
            () = drive(rx,1,|| async { first.simple_query("select 1").await.is_ok() }, |vm| {
                events.send(vm.name).unwrap();
                async { std::future::pending().await }
            }) => {},
        }
    });
    assert_eq!(seen.recv().await.as_deref(), Some("0"));
    old.abort();
    let _ = old.await;
    tokio::time::timeout(Duration::from_secs(3), async {
        second
            .query_one("select pg_advisory_lock($1)", &[&key])
            .await
            .unwrap();
        worker.await.unwrap();
        assert_eq!(seen.recv().await, None);
    })
    .await
    .unwrap();
    drop(second);
    new.await.unwrap().unwrap();
}

fn member(id: usize) -> Member {
    Member {
        name: id.to_string(),
        id: None,
        stopped: false,
        idle: true,
        leaving: false,
    }
}

#[tokio::test(start_paused = true)]
async fn a_completion_between_heartbeats_requires_fresh_leadership_to_refill() {
    let (tx, rx) = watch::channel(Vec::new());
    tx.send_replace(vec![member(1), member(2)]);
    let leader = std::cell::Cell::new(true);
    let launches = std::cell::Cell::new(0);
    let run = drive(
        rx,
        1,
        || async { leader.get() },
        |_| async {
            launches.set(launches.get() + 1);
            tokio::time::sleep(Duration::from_millis(1050)).await;
            // The lock goes away just as the first command finishes.
            leader.set(false);
            Ok(())
        },
    );
    tokio::time::timeout(Duration::from_secs(2), run)
        .await
        .unwrap();
    assert_eq!(launches.get(), 1);
}

#[tokio::test(start_paused = true)]
async fn burst_refills_slots_before_the_next_leader_tick_even_with_eight_bad_members() {
    for limit in [8, 16] {
        let (tx, rx) = watch::channel(Vec::new());
        let (results, mut events) = tokio::sync::mpsc::unbounded_channel();
        let task = tokio::spawn(drive(
            rx,
            limit,
            || async { true },
            move |vm| {
                let results = results.clone();
                async move {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    let id = vm.name.parse::<usize>().unwrap();
                    results.send(id).unwrap();
                    anyhow::ensure!(id >= 8, "not ready");
                    Ok(())
                }
            },
        ));
        let start = Instant::now();
        tx.send_replace((0..51).map(member).collect());
        let mut seen = HashSet::new();
        for _ in 0..51 {
            let id = tokio::time::timeout(Duration::from_secs(2), events.recv())
                .await
                .unwrap()
                .unwrap();
            assert!(seen.insert(id));
        }
        assert_eq!(
            start.elapsed().as_secs(),
            51_u64.div_ceil(u64::try_from(limit).unwrap())
        );
        drop(tx);
        task.await.unwrap();
    }
}

#[tokio::test(start_paused = true)]
async fn instant_failures_cannot_flood_the_provider() {
    let (tx, rx) = watch::channel(Vec::new());
    let (events, mut seen) = tokio::sync::mpsc::unbounded_channel();
    let task = tokio::spawn(drive(
        rx,
        2,
        || async { true },
        move |_| {
            events.send(Instant::now()).unwrap();
            async { anyhow::bail!("throttled") }
        },
    ));
    tx.send_replace((0..5).map(member).collect());
    let start = Instant::now();
    for second in [0, 0, 1, 1, 2] {
        assert_eq!((seen.recv().await.unwrap() - start).as_secs(), second);
    }
    drop(tx);
    task.await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn stale_members_leave_the_queue_and_retries_back_off_without_blocking_others() {
    let mut queue = Queue::default();
    queue.refresh(&[member(1), member(2), member(3)]);
    let first = queue.pending.pop_front().unwrap();
    queue.busy.insert(first.name.clone());
    queue.refresh(&[member(4), member(3), member(1)]);
    assert_eq!(queue.pending, [member(3), member(4)]);
    for seconds in [30, 60, 120, 240, 240] {
        queue.finish(first.name.clone(), Err(anyhow::anyhow!("throttled")));
        tokio::time::advance(Duration::from_secs(seconds - 1)).await;
        queue.refresh(&[first.clone(), member(5)]);
        assert_eq!(queue.pending, [member(5)]);
        tokio::time::advance(Duration::from_secs(1)).await;
        queue.refresh(&[first.clone(), member(5)]);
        assert_eq!(queue.pending, [member(5), first.clone()]);
        queue.pending.pop_back();
    }
}
