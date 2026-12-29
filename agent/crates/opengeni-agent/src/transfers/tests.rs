use super::*;
use opengeni_agent_engine::update_drain::UpdateDrain;
use opengeni_agent_platform::NativePlatform;
use sha2::Digest as _;
use std::io::{BufRead as _, BufReader, Write as _};
use std::sync::mpsc;
use std::time::Duration;

const ID: &str = "xfer-test";
pub(crate) const BODY: &[u8] = b"the content";

/// Storage that sends half of [`BODY`], and the rest once it is told to.
pub(crate) fn storage() -> (String, mpsc::Sender<()>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/?signature=one", listener.local_addr().unwrap());
    let (finish, finished) = mpsc::channel();
    std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let lines = BufReader::new(stream.try_clone().unwrap()).lines();
        for line in lines.map_while(Result::ok) {
            if line.is_empty() {
                break;
            }
        }
        let (first, rest) = BODY.split_at(5);
        let length = BODY.len();
        write!(
            stream,
            "HTTP/1.1 200 OK\r\ncontent-length: {length}\r\n\r\n"
        )
        .unwrap();
        stream.write_all(first).unwrap();
        if finished.recv().is_ok() {
            let _ = stream.write_all(rest);
        }
    });
    (url, finish)
}

pub(crate) fn start(url: &str) -> Op {
    Op::OpStart(v1::OpStart {
        op: Some(v1::op_start::Op::FileFetch(v1::FileFetch {
            url: url.into(),
            path: "file".into(),
            size: Some(BODY.len() as u64),
            sha256: hex::encode(sha2::Sha256::digest(BODY)),
            ..Default::default()
        })),
        ..Default::default()
    })
}

struct Rig {
    dir: tempfile::TempDir,
    platform: Arc<NativePlatform>,
    transfers: Transfers,
}

impl Rig {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        Self {
            platform: Arc::new(NativePlatform::with_root(dir.path())),
            dir,
            transfers: Transfers::default(),
        }
    }

    fn call(&self, op: Op) -> v1::ControlResponse {
        self.call_as(ID, op)
    }

    fn call_as(&self, id: &str, op: Op) -> v1::ControlResponse {
        let request = v1::ControlRequest {
            request_id: id.into(),
            op: Some(op),
            ..Default::default()
        };
        self.transfers.serve(&self.platform, &request, ())
    }

    fn query(&self) -> v1::OpStatus {
        status(self.call(Op::OpQuery(v1::OpQuery { op_id: ID.into() })))
    }

    fn cancel(&self) -> v1::OpStatus {
        status(self.call(Op::OpCancel(v1::OpCancel { op_id: ID.into() })))
    }

    async fn until(&self, reached: impl Fn(&v1::OpStatus) -> bool) -> v1::OpStatus {
        let wait = async {
            loop {
                let status = self.query();
                if reached(&status) {
                    return status;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(10), wait)
            .await
            .unwrap()
    }

    async fn until_empty(&self) {
        let wait = async {
            while std::fs::read_dir(self.dir.path()).unwrap().count() > 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(10), wait)
            .await
            .unwrap();
    }
}

fn status(response: v1::ControlResponse) -> v1::OpStatus {
    match response.result {
        Some(ResultBody::OpStatus(status)) => status,
        Some(ResultBody::OpStart(started)) => started.status.unwrap(),
        other => panic!("{other:?} {:?}", response.error),
    }
}

fn complete(status: &v1::OpStatus) -> bool {
    status.state == v1::OpState::Complete as i32
}

#[tokio::test]
async fn repeating_a_start_returns_the_same_job_running_or_ended() {
    let rig = Rig::new();
    let (url, finish) = storage();
    assert!(!complete(&status(rig.call(start(&url)))));
    rig.until(|status| status.transferred_bytes == 5).await;
    assert!(!rig.dir.path().join("file").exists());

    // Signed again after a lost answer; the first download goes on.
    let again = status(rig.call(start("http://127.0.0.1:1/?signature=two")));
    assert_eq!(again.transferred_bytes, 5);
    finish.send(()).unwrap();
    let ended = rig.until(complete).await;
    assert_eq!(ended.transferred_bytes, BODY.len() as u64);
    let exit = ended.exit.unwrap();
    assert_eq!(exit.failure_code, "");
    assert_eq!(
        exit.file_fetch_outcome(),
        v1::FileFetchOutcome::Created,
        "{exit:?}"
    );
    assert_eq!(exit.totals["content"], BODY.len() as u64);
    let path = rig.dir.path().join("file");
    assert_eq!(std::fs::read(&path).unwrap(), BODY);

    std::fs::write(&path, "changed since").unwrap();
    assert!(complete(&status(rig.call(start(&url)))));
    assert!(!rig.cancel().exit.unwrap().cancelled, "it had succeeded");
    assert_eq!(std::fs::read(&path).unwrap(), b"changed since");
}

#[tokio::test]
async fn an_id_belongs_to_the_request_it_started() {
    let rig = Rig::new();
    let (url, _finish) = storage();
    rig.call(start(&url));
    let Op::OpStart(mut other) = start(&url) else {
        unreachable!()
    };
    let Some(v1::op_start::Op::FileFetch(request)) = &mut other.op else {
        unreachable!()
    };
    request.path = "elsewhere".into();
    let error = rig.call(Op::OpStart(other)).error.unwrap();
    assert_eq!(error.code, v1::ErrorCode::Protocol as i32);
}

#[tokio::test]
async fn cancelling_ends_the_transfer_and_removes_what_it_had() {
    let rig = Rig::new();
    let (url, _finish) = storage();
    rig.call(start(&url));
    rig.until(|status| status.transferred_bytes == 5).await;
    assert!(rig.cancel().exit.unwrap().cancelled);
    rig.until_empty().await;
    assert!(rig.query().exit.unwrap().cancelled);
}

#[tokio::test]
async fn an_ended_transfer_is_forgotten_after_a_day_and_a_running_one_never() {
    let rig = Rig::new();
    let (url, finish) = storage();
    rig.call(start(&url));
    let job = rig.transfers.jobs()[ID].clone();
    let later = Instant::now() + REMEMBERED * 2;
    assert!(job.is_remembered(later), "it is running");
    finish.send(()).unwrap();
    rig.until(complete).await;
    assert!(job.is_remembered(Instant::now()));
    assert!(!job.is_remembered(later));
}

#[tokio::test]
async fn a_start_that_arrives_after_its_cancellation_does_nothing() {
    let rig = Rig::new();
    assert_eq!(rig.query().lost_reason(), v1::OpLostReason::AgentRestarted);
    assert!(rig.cancel().exit.unwrap().cancelled);
    let response = rig.call(start("http://127.0.0.1:1/"));
    let Some(ResultBody::OpStart(started)) = response.result else {
        panic!("{response:?}")
    };
    assert!(!started.accepted);
    assert!(started.status.unwrap().exit.unwrap().cancelled);
}

#[tokio::test]
async fn a_failure_is_reported_with_its_code_and_without_the_address() {
    let rig = Rig::new();
    std::fs::write(rig.dir.path().join("file"), "other").unwrap();
    rig.call(start("http://127.0.0.1:1/?signature=secret-token"));
    let exit = rig.until(complete).await.exit.unwrap();
    assert_eq!(exit.failure_code, transfer::EXISTS);
    let message = &exit.failure_detail["message"];
    assert!(
        message.starts_with("another file already exists at "),
        "{message}"
    );
    assert!(!format!("{exit:?}").contains("secret-token"));
}

#[tokio::test]
async fn a_removed_connection_cancels_its_transfers() {
    let mut rig = Rig::new();
    let (url, _finish) = storage();
    rig.call(start(&url));
    rig.until(|status| status.transferred_bytes == 5).await;
    rig.transfers = Transfers::default();
    rig.until_empty().await;
}

#[tokio::test]
async fn a_running_transfer_holds_back_an_update_until_it_ends() {
    let rig = Rig::new();
    let drain = Arc::new(UpdateDrain::default());
    let (url, finish) = storage();
    opengeni_agent_platform::with_work_reservation_sync(drain.reserve_work(None), || {
        rig.call(start(&url))
    });
    rig.until(|status| status.transferred_bytes == 5).await;
    assert_eq!(drain.snapshot().unwrap().routed, 1);
    finish.send(()).unwrap();
    rig.until(complete).await;
    let wait = async {
        while drain.snapshot().unwrap().routed != 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), wait)
        .await
        .unwrap();
}

#[tokio::test]
async fn only_transfer_ids_and_plain_requests_are_accepted() {
    let rig = Rig::new();
    for id in ["fetch-1", "xfer-", "xfer-../../x", &"xfer-1".repeat(30)] {
        let response = rig.call_as(id, start("http://127.0.0.1:1/"));
        assert!(response.error.is_some(), "{id}");
    }
    let attach = Op::OpAttach(v1::OpAttach {
        op_id: ID.into(),
        ..Default::default()
    });
    assert!(rig.call(attach).error.is_some());
    assert!(!handles(&v1::ControlRequest {
        op: Some(Op::OpQuery(v1::OpQuery {
            op_id: "exec-1".into()
        })),
        ..Default::default()
    }));
}

/// Storage that takes one upload and answers once it is told to.
fn receiving_storage() -> (String, mpsc::Sender<()>, mpsc::Receiver<Vec<u8>>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/?signature=one", listener.local_addr().unwrap());
    let (answer, answered) = mpsc::channel();
    let (body, received) = mpsc::channel();
    std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut line = String::new();
        while reader.read_line(&mut line).unwrap() > 2 {
            line.clear();
        }
        let mut content = vec![0; BODY.len()];
        std::io::Read::read_exact(&mut reader, &mut content).unwrap();
        body.send(content).unwrap();
        if answered.recv().is_ok() {
            let _ = write!(stream, "HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
        }
    });
    (url, answer, received)
}

fn send(upload: Option<v1::FileUpload>) -> Op {
    Op::OpStart(v1::OpStart {
        op: Some(v1::op_start::Op::FileSend(v1::FileSend {
            path: "file".into(),
            upload,
            ..Default::default()
        })),
        ..Default::default()
    })
}

#[tokio::test]
async fn a_file_is_read_and_then_sent_once_however_often_the_start_is_repeated() {
    let rig = Rig::new();
    std::fs::write(rig.dir.path().join("file"), BODY).unwrap();
    rig.call_as("xfer-read", send(None));
    let read = loop {
        let query = Op::OpQuery(v1::OpQuery {
            op_id: "xfer-read".into(),
        });
        let status = status(rig.call_as("xfer-read", query));
        if complete(&status) {
            break status.exit.unwrap();
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    };
    assert_eq!(read.totals["content"], BODY.len() as u64);

    let (url, answer, received) = receiving_storage();
    let upload = |url: &str| {
        send(Some(v1::FileUpload {
            size: Some(read.totals["content"]),
            sha256: read.digests["sha256"].clone(),
            parts: vec![v1::FileUploadPart {
                url: url.into(),
                size: BODY.len() as u64,
                ..Default::default()
            }],
        }))
    };
    rig.call(upload(&url));
    assert_eq!(received.recv().unwrap(), BODY);
    // Signed again after a lost answer: the first upload goes on.
    assert!(!complete(&status(
        rig.call(upload("http://127.0.0.1:1/?signature=two"))
    )));
    answer.send(()).unwrap();
    let sent = rig.until(complete).await.exit.unwrap();
    assert_eq!(sent.failure_code, "");
    assert_eq!(sent.digests, read.digests);
    assert_eq!(sent.totals, read.totals);
    assert!(complete(&status(rig.call(upload("http://127.0.0.1:1/")))));
}
