
import { useEffect, useRef, useState } from "react";
import { supabase } from "../lib/supabaseClient";

const ICE_SERVERS = {
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" },
  ],
};

export default function CallManager({ user, activeChat }) {
  const [call, setCall] = useState(null);
  const [status, setStatus] = useState("");
  const [muted, setMuted] = useState(false);
  const [cameraOff, setCameraOff] = useState(false);
  const [speakerOff, setSpeakerOff] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [sharing, setSharing] = useState(false);

  const pcRef = useRef(null);
  const screenStreamRef = useRef(null);
  const remoteAudioRef = useRef(null);
  const streamRef = useRef(null);
  const channelRef = useRef(null);
  const remoteVideoRef = useRef(null);
  const localVideoRef = useRef(null);
  const seenSignals = useRef(new Set());

  function closeConnection() {
    if (screenStreamRef.current) {
      screenStreamRef.current.getTracks().forEach(track => track.stop());
      screenStreamRef.current = null;
    }
    setSharing(false);

    if (pcRef.current) {
      pcRef.current.close();
      pcRef.current = null;
    }

    if (streamRef.current) {
      streamRef.current.getTracks().forEach(track => track.stop());
      streamRef.current = null;
    }

    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = null;
    }

    if (localVideoRef.current) {
      localVideoRef.current.srcObject = null;
    }

    if (remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = null;
    }

    setMuted(false);
    setCameraOff(false);
    setSpeakerOff(false);
    setMinimized(false);
  }

  async function getMedia(video) {
    return navigator.mediaDevices.getUserMedia({
      audio: true,
      video,
    });
  }

  async function createPeerConnection(video) {
    const pc = new RTCPeerConnection(ICE_SERVERS);

    pc.onicecandidate = async event => {
      if (!event.candidate || !activeChat) return;

      await supabase.from("call_signals").insert({
        conversation_id: activeChat.id,
        sender_id: user.id,
        recipient_id: activeChat.person.id,
        signal_type: "ice",
        payload: event.candidate.toJSON(),
      });
    };

    pc.ontrack = event => {
      if (remoteVideoRef.current) {
        remoteVideoRef.current.srcObject = event.streams[0];
      }
      if (remoteAudioRef.current) {
        remoteAudioRef.current.srcObject = event.streams[0];
        remoteAudioRef.current.muted = speakerOff;
        remoteAudioRef.current.play().catch(() => {});
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "connected") {
        setStatus("Connected");
      }

      if (
        pc.connectionState === "failed" ||
        pc.connectionState === "disconnected"
      ) {
        setStatus("Connection interrupted");
      }
    };

    const stream = await getMedia(video);
    streamRef.current = stream;

    stream.getTracks().forEach(track => {
      pc.addTrack(track, stream);
    });

    if (localVideoRef.current) {
      localVideoRef.current.srcObject = stream;
    }

    pcRef.current = pc;
    return pc;
  }

  async function sendSignal(type, payload = null) {
    if (!activeChat) return;

    const { error } = await supabase.from("call_signals").insert({
      conversation_id: activeChat.id,
      sender_id: user.id,
      recipient_id: activeChat.person.id,
      signal_type: type,
      payload,
    });

    if (error) throw error;
  }

  async function startCall(video) {
    try {
      if (!activeChat || call) return;

      setStatus("Starting call...");
      const pc = await createPeerConnection(video);

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      await sendSignal("offer", {
        description: offer,
        video,
      });

      setCall({
        direction: "outgoing",
        video,
      });

      setStatus("Calling...");
    } catch (error) {
      closeConnection();
      setCall(null);
      setStatus(error.message || "Could not start call");
    }
  }

  async function acceptCall() {
    try {
      if (!call?.incomingOffer) return;

      setStatus("Connecting...");
      const pc = await createPeerConnection(call.video);

      await pc.setRemoteDescription(
        new RTCSessionDescription(call.incomingOffer)
      );

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      await sendSignal("answer", {
        description: answer,
      });

      setCall({
        direction: "incoming",
        video: call.video,
        accepted: true,
      });

      setStatus("Connecting...");
    } catch (error) {
      closeConnection();
      setCall(null);
      setStatus(error.message || "Could not accept call");
    }
  }

  async function rejectCall() {
    await sendSignal("reject");
    closeConnection();
    setCall(null);
    setStatus("Call rejected");
  }

  async function endCall() {
    try {
      await sendSignal("end");
    } catch (error) {
      console.error("Could not send call end signal:", error);
    }

    closeConnection();
    setCall(null);
    setStatus("Call ended");
  }

  useEffect(() => {
    if (!call?.video) return;

    const stream = streamRef.current;
    const videoElement = localVideoRef.current;

    if (stream && videoElement) {
      videoElement.srcObject = stream;
      videoElement.play().catch(() => {});
    }
  }, [call]);

  useEffect(() => {
    if (!activeChat) return;

    seenSignals.current.clear();

    const channel = supabase
      .channel("calls-" + activeChat.id + "-" + user.id)
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "call_signals",
          filter: `conversation_id=eq.${activeChat.id}`,
        },
        async event => {
          const signal = event.new;

          if (
            signal.recipient_id !== user.id ||
            seenSignals.current.has(signal.id)
          ) return;

          seenSignals.current.add(signal.id);

          try {
            if (signal.signal_type === "offer" && !call) {
              setCall({
                direction: "incoming",
                incomingOffer: signal.payload.description,
                video: signal.payload.video,
                accepted: false,
              });
              setStatus("Incoming call");
            }

            if (
              signal.signal_type === "answer" &&
              pcRef.current &&
              pcRef.current.signalingState === "have-local-offer"
            ) {
              await pcRef.current.setRemoteDescription(
                new RTCSessionDescription(signal.payload.description)
              );
              setStatus("Connecting...");
            }

            if (signal.signal_type === "ice" && pcRef.current) {
              await pcRef.current.addIceCandidate(
                new RTCIceCandidate(signal.payload)
              );
            }

            if (
              signal.signal_type === "reject" ||
              signal.signal_type === "end"
            ) {
              closeConnection();
              setCall(null);
              setStatus(
                signal.signal_type === "reject"
                  ? "Call rejected"
                  : "Call ended"
              );
            }
          } catch (error) {
            console.error("Call signal error:", error);
          }
        }
      )
      .subscribe();

    channelRef.current = channel;

    return () => {
      supabase.removeChannel(channel);
      closeConnection();
      setCall(null);
    };
  }, [activeChat?.id, user.id]);

  function toggleMute() {
    const tracks = streamRef.current?.getAudioTracks() || [];
    const next = !muted;

    tracks.forEach(track => {
      track.enabled = !next;
    });

    setMuted(next);
  }

  function toggleSpeaker() {
    const next = !speakerOff;
    if (remoteAudioRef.current) {
      remoteAudioRef.current.muted = next;
    }
    setSpeakerOff(next);
  }

  async function toggleScreenShare() {
    const pc = pcRef.current;

    if (!pc || !call?.video) return;

    try {
      if (sharing) {
        const cameraTrack = streamRef.current?.getVideoTracks()[0];
        const sender = pc.getSenders().find(item => item.track?.kind === "video");

        if (cameraTrack && sender) {
          await sender.replaceTrack(cameraTrack);
        }

        screenStreamRef.current?.getTracks().forEach(track => track.stop());
        screenStreamRef.current = null;
        setSharing(false);
        return;
      }

      if (!navigator.mediaDevices?.getDisplayMedia) {
        setStatus("Screen sharing is not supported by this browser.");
        return;
      }

      const screenStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
      });

      const screenTrack = screenStream.getVideoTracks()[0];
      const sender = pc.getSenders().find(item => item.track?.kind === "video");

      if (!screenTrack || !sender) {
        screenStream.getTracks().forEach(track => track.stop());
        setStatus("Could not start screen sharing.");
        return;
      }

      screenStreamRef.current = screenStream;
      await sender.replaceTrack(screenTrack);
      setSharing(true);

      screenTrack.onended = async () => {
        const cameraTrack = streamRef.current?.getVideoTracks()[0];

        if (cameraTrack && pcRef.current) {
          const videoSender = pcRef.current
            .getSenders()
            .find(item => item.track?.kind === "video");

          if (videoSender) await videoSender.replaceTrack(cameraTrack);
        }

        screenStreamRef.current = null;
        setSharing(false);
      };

      setStatus("Sharing screen");
    } catch (error) {
      setStatus(error.message || "Screen sharing cancelled.");
    }
  }

  function toggleCamera() {
    const tracks = streamRef.current?.getVideoTracks() || [];
    const next = !cameraOff;

    tracks.forEach(track => {
      track.enabled = !next;
    });

    setCameraOff(next);
  }

  if (!activeChat) return null;

  return (
    <div className="call-manager">
      <div className="call-buttons">
        <button
          type="button"
          onClick={() => startCall(false)}
          disabled={!!call}
        >
          <span className="call-icon" aria-hidden="true">☎</span>
          <span className="call-button-label">Audio</span>
        </button>

        <button
          type="button"
          onClick={() => startCall(true)}
          disabled={!!call}
        >
          <span className="call-icon" aria-hidden="true">▣</span>
          <span className="call-button-label">Video</span>
        </button>
      </div>

      {status && <p className="call-status">{status}</p>}

      <audio ref={remoteAudioRef} autoPlay playsInline />

      {call && (
        <div className={`nexora-call${minimized ? " minimized" : ""}`}>
          <div className="nexora-call-top">
            <h3>
            {call.direction === "incoming" && !call.accepted
              ? "Incoming call"
              : call.video
                ? "Video call"
                : "Voice call"}
            </h3>
            <button type="button" onClick={() => setMinimized(value => !value)}>
              {minimized ? "Restore" : "Minimize"}
            </button>
          </div>

          {!minimized && call.video && (
            <div className="nexora-call-videos">
              <video
                ref={remoteVideoRef}
                autoPlay
                muted
                playsInline
              />
              <video
                ref={localVideoRef}
                autoPlay
                muted
                playsInline
              />
            </div>
          )}

          {!minimized && call.direction === "incoming" && !call.accepted ? (
            <>
              <button type="button" onClick={acceptCall}>
                Accept
              </button>
              <button type="button" onClick={rejectCall}>
                Reject
              </button>
            </>
          ) : !minimized ? (
            <div className="nexora-call-controls">
              <button type="button" onClick={toggleMute}>
                {muted ? "Unmute mic" : "Mute mic"}
              </button>
              <button type="button" onClick={toggleSpeaker}>
                {speakerOff ? "Speaker on" : "Speaker off"}
              </button>

              {call.video && (
                <>
                  <button type="button" onClick={toggleCamera}>
                    {cameraOff ? "Camera on" : "Camera off"}
                  </button>
                  <button type="button" onClick={toggleScreenShare}>
                    {sharing ? "Stop sharing" : "Share screen"}
                  </button>
                </>
              )}

              <button className="end-call-button" type="button" onClick={endCall}>
                End call
              </button>
            </div>
          ) : null}
          {!minimized && <p className="nexora-call-status">{status}</p>}
        </div>
      )}
    </div>
  );
}
