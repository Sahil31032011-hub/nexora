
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

  const pcRef = useRef(null);
  const streamRef = useRef(null);
  const channelRef = useRef(null);
  const remoteVideoRef = useRef(null);
  const localVideoRef = useRef(null);
  const seenSignals = useRef(new Set());

  function closeConnection() {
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

    setMuted(false);
    setCameraOff(false);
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

      {call && (
        <div className="call-panel">
          <h3>
            {call.direction === "incoming" && !call.accepted
              ? "Incoming call"
              : call.video
                ? "Video call"
                : "Voice call"}
          </h3>

          {call.video && (
            <div className="call-videos">
              <video
                ref={remoteVideoRef}
                autoPlay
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

          {call.direction === "incoming" && !call.accepted ? (
            <>
              <button type="button" onClick={acceptCall}>
                Accept
              </button>
              <button type="button" onClick={rejectCall}>
                Reject
              </button>
            </>
          ) : (
            <>
              <button type="button" onClick={toggleMute}>
                {muted ? "Unmute" : "Mute"}
              </button>

              {call.video && (
                <button type="button" onClick={toggleCamera}>
                  {cameraOff ? "Camera on" : "Camera off"}
                </button>
              )}

              <button type="button" onClick={endCall}>
                End call
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
