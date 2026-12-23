import { useEffect, useRef, useState } from "react";
import { supabase } from "./lib/supabaseClient";
import AuthScreen from "./AuthScreen.jsx";
import CallManager from "./components/CallManager.jsx";
import "./App.css";

function App() {
  const [session, setSession] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let mounted = true;

    supabase.auth.getSession().then(({ data }) => {
      if (mounted) {
        setSession(data.session);
        setLoading(false);
      }
    });

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      if (mounted) {
        setSession(nextSession);
        setLoading(false);
      }
    });

    return () => {
      mounted = false;
      subscription.unsubscribe();
    };
  }, []);

  if (loading) {
    return <div className="auth-page">Loading Nexora...</div>;
  }

  return session?.user
    ? <Dashboard user={session.user} />
    : <AuthScreen />;
}

export default App;

function Dashboard({ user }) {
  const [profile, setProfile] = useState(null);
  const [search, setSearch] = useState("");
  const [users, setUsers] = useState([]);
  const [chats, setChats] = useState([]);
  const [activeChat, setActiveChat] = useState(null);
  const [messages, setMessages] = useState([]);
  const [message, setMessage] = useState("");
  const [showEmoji, setShowEmoji] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loadingMessages, setLoadingMessages] = useState(false);

  const bottomRef = useRef(null);
  const fileRef = useRef(null);

  const displayName =
    profile?.display_name ||
    profile?.username ||
    user.user_metadata?.display_name ||
    user.user_metadata?.username ||
    user.email?.split("@")[0] ||
    "User";

  useEffect(() => {
    loadProfile();
    loadChats();
  }, [user.id]);

  useEffect(() => {
    const timer = setTimeout(() => {
      searchUsers();
    }, 300);

    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    if (!activeChat) {
      setMessages([]);
      return;
    }

    loadMessages(activeChat.id);

    const channel = supabase
      .channel("messages-" + activeChat.id)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "messages",
          filter: `conversation_id=eq.${activeChat.id}`,
        },
        () => loadMessages(activeChat.id)
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [activeChat?.id]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  async function loadProfile() {
    const { data, error } = await supabase
      .from("profiles")
      .select("id, username, display_name")
      .eq("id", user.id)
      .maybeSingle();

    if (error) console.error("Profile:", error.message);
    setProfile(data);
  }

  async function searchUsers() {
    const term = search.trim();

    if (!term) {
      setUsers([]);
      return;
    }

    const { data, error } = await supabase
      .from("profiles")
      .select("id, username, display_name")
      .ilike("username", `%${term}%`)
      .neq("id", user.id)
      .limit(20);

    if (error) {
      setError(error.message);
      return;
    }

    setUsers(data || []);
  }

  async function loadChats() {
    const { data: memberships, error } = await supabase
      .from("conversation_members")
      .select("conversation_id")
      .eq("user_id", user.id);

    if (error) {
      setError("Could not load chats: " + error.message);
      return;
    }

    const results = await Promise.all(
      (memberships || []).map(async item => {
        const { data: members } = await supabase
          .from("conversation_members")
          .select("user_id")
          .eq("conversation_id", item.conversation_id);

        const other = members?.find(m => m.user_id !== user.id);

        if (!other) return null;

        const { data: person } = await supabase
          .from("profiles")
          .select("id, username, display_name")
          .eq("id", other.user_id)
          .maybeSingle();

        if (!person) return null;

        return {
          id: item.conversation_id,
          person,
        };
      })
    );

    setChats(results.filter(Boolean));
  }

  async function openChat(person) {
    setError("");
    setBusy(true);

    try {
      const { data, error } = await supabase.rpc(
        "get_or_create_direct_conversation",
        { target_user: person.id }
      );

      if (error) throw error;

      const conversationId = data;

      if (!conversationId) {
        throw new Error("Could not create conversation.");
      }

      const chat = {
        id: conversationId,
        person,
      };

      setActiveChat(chat);
      setSearch("");
      setUsers([]);

      await loadChats();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function loadMessages(conversationId) {
    setLoadingMessages(true);

    const { data, error } = await supabase
      .from("messages")
      .select("*")
      .eq("conversation_id", conversationId)
      .order("created_at", { ascending: true })
      .limit(300);

    if (error) {
      setError("Could not load messages: " + error.message);
      setLoadingMessages(false);
      return;
    }

    const formatted = await Promise.all(
      (data || []).map(async msg => {
        if (!msg.media_path) return msg;

        const { data: signed, error: signError } =
          await supabase.storage
            .from("chat-media")
            .createSignedUrl(msg.media_path, 3600);

        if (signError) {
          return { ...msg, media_url: null };
        }

        return {
          ...msg,
          media_url: signed.signedUrl,
        };
      })
    );

    setMessages(formatted);
    setLoadingMessages(false);
  }

  async function sendText(e) {
    e.preventDefault();

    if (!message.trim() || !activeChat || busy) return;

    const text = message.trim();
    setMessage("");
    setBusy(true);
    setError("");

    const { error } = await supabase
      .from("messages")
      .insert({
        conversation_id: activeChat.id,
        sender_id: user.id,
        content: text,
        message_type: "text",
      });

    if (error) {
      setMessage(text);
      setError(error.message);
    } else {
      loadMessages(activeChat.id);
    }

    setBusy(false);
  }

  async function sendFile(e) {
    const file = e.target.files?.[0];
    e.target.value = "";

    if (!file || !activeChat) return;

    const isImage = file.type.startsWith("image/");
    const isVideo = file.type.startsWith("video/");

    if (!isImage && !isVideo) {
      setError("Please select an image or video.");
      return;
    }

    if (file.size > 25 * 1024 * 1024) {
      setError("File is too large. Maximum size is 25 MB.");
      return;
    }

    setBusy(true);
    setError("");

    const path =
      `${activeChat.id}/${user.id}/${crypto.randomUUID()}-${file.name}`;

    try {
      const { error: uploadError } = await supabase.storage
        .from("chat-media")
        .upload(path, file, {
          contentType: file.type,
          upsert: false,
        });

      if (uploadError) throw uploadError;

      const { error: insertError } = await supabase
        .from("messages")
        .insert({
          conversation_id: activeChat.id,
          sender_id: user.id,
          content: file.name,
          message_type: isImage ? "image" : "video",
          media_path: path,
          file_name: file.name,
        });

      if (insertError) {
        await supabase.storage.from("chat-media").remove([path]);
        throw insertError;
      }

      await loadMessages(activeChat.id);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    const confirmed = window.confirm("Log out of Nexora?");
    if (!confirmed) return;

    const { error } = await supabase.auth.signOut();

    if (error) setError(error.message);
  }

  function personName(person) {
    return person.display_name || person.username || "User";
  }

  return (
    <main className="chat-app">
      <aside className="chat-sidebar">
        <header className="sidebar-header">
          <div className="brand">
            <div className="small-logo">N</div>
            <div>
              <strong>NEXORA</strong>
              <small>PRIVATE MESSAGING</small>
            </div>
          </div>

          <button className="logout-small" onClick={logout}>
            Logout
          </button>
        </header>

        <div className="my-profile">
          <div className="avatar">{displayName[0]?.toUpperCase()}</div>
          <div className="profile-info">
            <strong>{displayName}</strong>
            <small>{user.email}</small>
          </div>
        </div>

        <div className="search-area">
          <input
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search username..."
          />
        </div>

        {search.trim() ? (
          <section className="side-section">
            <h3>SEARCH RESULTS</h3>

            {users.map(person => (
              <button
                className="user-item"
                key={person.id}
                onClick={() => openChat(person)}
                disabled={busy}
              >
                <div className="avatar">
                  {personName(person)[0]?.toUpperCase()}
                </div>
                <div>
                  <strong>{personName(person)}</strong>
                  <small>@{person.username}</small>
                </div>
              </button>
            ))}

            {users.length === 0 && (
              <p className="empty-text">No users found.</p>
            )}
          </section>
        ) : (
          <section className="side-section">
            <h3>YOUR CHATS</h3>

            {chats.map(chat => (
              <button
                className={
                  "user-item " +
                  (activeChat?.id === chat.id ? "selected" : "")
                }
                key={chat.id}
                onClick={() => setActiveChat(chat)}
              >
                <div className="avatar">
                  {personName(chat.person)[0]?.toUpperCase()}
                </div>
                <div>
                  <strong>{personName(chat.person)}</strong>
                  <small>@{chat.person.username}</small>
                </div>
              </button>
            ))}

            {chats.length === 0 && (
              <p className="empty-text">
                No chats yet. Search for a user to start.
              </p>
            )}
          </section>
        )}
      </aside>

      <section className="chat-main">
        {activeChat ? (
          <>
            <header className="chat-header">
              <div className="avatar">
                {personName(activeChat.person)[0]?.toUpperCase()}
              </div>
              <div>
                <strong>{personName(activeChat.person)}</strong>
                <small>@{activeChat.person.username}</small>
              </div>
              <div className="header-call-controls">
                <CallManager user={user} activeChat={activeChat} />
              </div>
            </header>

            <div className="messages-area">
              {loadingMessages && (
                <p className="empty-text">Loading messages...</p>
              )}

              {!loadingMessages && messages.length === 0 && (
                <div className="empty-chat">
                  <div className="empty-icon">✦</div>
                  <h2>Start a conversation</h2>
                  <p>Send your first message to {personName(activeChat.person)}.</p>
                </div>
              )}

              {messages.map(msg => (
                <div
                  key={msg.id}
                  className={
                    "message-row " +
                    (msg.sender_id === user.id ? "mine" : "theirs")
                  }
                >
                  <div className="message-bubble">
                    {msg.message_type === "image" && msg.media_url && (
                      <a href={msg.media_url} target="_blank" rel="noreferrer">
                        <img
                          className="chat-image"
                          src={msg.media_url}
                          alt={msg.file_name || "Shared image"}
                        />
                      </a>
                    )}

                    {msg.message_type === "video" && msg.media_url && (
                      <video
                        className="chat-video"
                        src={msg.media_url}
                        controls
                      />
                    )}

                    {msg.message_type === "text" && (
                      <p>{msg.content}</p>
                    )}

                    {(msg.message_type === "image" ||
                      msg.message_type === "video") &&
                      !msg.media_url && (
                        <p>Media unavailable</p>
                      )}

                    <time>
                      {new Date(msg.created_at).toLocaleTimeString([], {
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </time>
                  </div>
                </div>
              ))}

              <div ref={bottomRef} />
            </div>

            {showEmoji && (
              <div className="emoji-picker">
                {["😀","😃","😄","😁","😆","😅","😂","🤣","😊","😍","🥰","😘","😎","🤔","😭","😡","👍","👎","👏","🙏","❤️","💕","💖","🔥","🎉","✨","💯","🥳","🤝","🙌","💀","👀","😴","🤗","😇","🤩","😋","🤭","💔","🌹","⭐","🚀","🎂","😜","😉","😌","🥺","😏","🤯","🫶","💫"].map(emoji => (
                  <button
                    key={emoji}
                    type="button"
                    onClick={() => setMessage(current => current + emoji)}
                  >
                    {emoji}
                  </button>
                ))}
              </div>
            )}

            <form className="message-form" onSubmit={sendText}>
              <button
                type="button"
                className="attach-button"
                onClick={() => setShowEmoji(value => !value)}
                disabled={busy}
                title="Choose emoji"
              >
                😀
              </button>

              <button
                type="button"
                className="attach-button"
                onClick={() => fileRef.current?.click()}
                disabled={busy}
                title="Share photo or video"
              >
                +
              </button>

              <input
                ref={fileRef}
                type="file"
                accept="image/*,video/*"
                hidden
                onChange={sendFile}
              />

              <input
                value={message}
                onChange={e => setMessage(e.target.value)}
                placeholder="Write a message..."
              />

              <button
                type="submit"
                className="send-button"
                disabled={busy || !message.trim()}
              >
                Send
              </button>
            </form>
          </>
        ) : (
          <div className="welcome-chat">
            <div className="welcome-logo">N</div>
            <h1>Welcome to Nexora</h1>
            <p>Search for someone and start a private conversation.</p>
          </div>
        )}

        {error && (
          <div className="dashboard-error">
            {error}
            <button onClick={() => setError("")}>×</button>
          </div>
        )}
      </section>
    </main>
  );
}
