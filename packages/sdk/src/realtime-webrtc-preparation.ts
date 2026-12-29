import { domException } from "./dom-compat";
/** A local offer: no microphone, provider request, or session ownership. */
export type PreparedRealtimeWebrtc = {
  /** The prepared peer connection; it stays owned by this preparation until claimed. */
  readonly peerConnection: RTCPeerConnection;
  /**
   * The prepared offer, without claiming it, so a connection can be
   * prepared for it in advance. Null when the host creates SDP after capture.
   */
  offer(): { sdp: string; dataChannelId?: number | undefined } | null;
  claim(): {
    peerConnection: RTCPeerConnection;
    events: RTCDataChannel;
    sender: RTCRtpSender | null;
    /** The send-only video sender, when the offer was prepared with video. */
    videoSender?: RTCRtpSender | null;
    /** The id of the pre-negotiated events channel, when the offer has one. */
    dataChannelId?: number | undefined;
    sdp: string | null;
  };
  stop(): void;
};

/**
 * The events data channel. With an id it is pre-negotiated (WARP): both sides
 * know it from the offer, so it opens with the connection instead of after
 * an in-band open handshake.
 */
export function createRealtimeEventsChannel(
  peerConnection: RTCPeerConnection,
  dataChannelId: number | undefined,
): RTCDataChannel {
  return dataChannelId === undefined
    ? peerConnection.createDataChannel("oai-events")
    : peerConnection.createDataChannel("oai-events", { negotiated: true, id: dataChannelId });
}

export async function prepareRealtimeWebrtc(options: {
  createPeerConnection(): RTCPeerConnection;
  signal: AbortSignal;
  /**
   * Add a send-only video section to the offer, so the caller can share a
   * camera or screen later without renegotiating. No track is attached yet.
   */
  video?: boolean | undefined;
  /** Pre-negotiate the events channel with this id (only where the route takes one). */
  dataChannelId?: number | undefined;
}): Promise<PreparedRealtimeWebrtc> {
  const check = () => {
    if (options.signal.aborted)
      throw options.signal.reason ?? domException("Aborted", "AbortError");
  };
  check();
  const peerConnection = options.createPeerConnection();
  let events: RTCDataChannel | null = null;
  let retired = false;
  const stop = () => {
    if (retired) return;
    retired = true;
    options.signal.removeEventListener("abort", stop);
    try {
      events?.close();
    } finally {
      peerConnection.close();
    }
  };
  options.signal.addEventListener("abort", stop, { once: true });
  try {
    events = createRealtimeEventsChannel(peerConnection, options.dataChannelId);
    // Older/custom hosts reuse the peer/channel but create SDP after capture.
    const sender =
      typeof peerConnection.addTransceiver === "function"
        ? peerConnection.addTransceiver("audio", { direction: "sendrecv" }).sender
        : null;
    const videoSender =
      sender && options.video
        ? peerConnection.addTransceiver("video", { direction: "sendonly" }).sender
        : null;
    let sdp: string | null = null;
    if (sender) {
      const offer = await peerConnection.createOffer();
      check();
      if (offer.type !== "offer" || !offer.sdp)
        throw Error("Browser did not create a WebRTC SDP offer");
      await peerConnection.setLocalDescription(offer);
      check();
      sdp = offer.sdp;
    }
    return {
      peerConnection,
      offer() {
        if (retired || !sdp) return null;
        return {
          sdp: peerConnection.localDescription?.sdp ?? sdp,
          ...(options.dataChannelId === undefined ? {} : { dataChannelId: options.dataChannelId }),
        };
      },
      claim() {
        if (retired) throw domException("Prepared WebRTC offer was retired", "AbortError");
        retired = true;
        options.signal.removeEventListener("abort", stop);
        return {
          peerConnection,
          events: events!,
          sender,
          videoSender,
          ...(options.dataChannelId === undefined ? {} : { dataChannelId: options.dataChannelId }),
          sdp: peerConnection.localDescription?.sdp ?? sdp,
        };
      },
      stop,
    };
  } catch (error) {
    stop();
    throw error;
  }
}
