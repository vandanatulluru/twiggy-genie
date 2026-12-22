import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";

const API = "";
const starterPrompts = [
  "Something spicy under ₹300, vegetarian, no peanuts",
  "A light Jain lunch",
  "Chicken biryani for two",
];

function Auth({ onLogin }) {
  const [signupMode, setSignupMode] = useState(true);
  const [error, setError] = useState("");
  const [form, setForm] = useState({ email: "", password: "", name: "", city: "Bengaluru", diet: "veg", budget: "500", allergens: "" });
  const update = (key) => (event) => setForm((value) => ({ ...value, [key]: event.target.value }));
  async function submit(event) {
    event.preventDefault();
    setError("");
    const body = {
      email: form.email,
      password: form.password,
      profile: { name: form.name, city: form.city, diet: form.diet, budget: Number(form.budget), allergens: form.allergens.split(",").map((item) => item.trim()).filter(Boolean) },
    };
    try {
      const response = await fetch(`${API}/api/auth/${signupMode ? "signup" : "login"}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(signupMode ? body : { email: body.email, password: body.password }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Unable to sign in");
      localStorage.setItem("twiggy-token", result.token);
      onLogin(result.token, result.profile);
    } catch (requestError) {
      setError(requestError.message);
    }
  }
  return (
    <main className="auth-page">
      <div className="auth-card">
        <div className="brand-mark">t</div>
        <p className="eyebrow">YOUR FOOD, YOUR WAY</p>
        <h1>{signupMode ? "Meet Genie." : "Welcome back."}</h1>
        <p className="muted">A thoughtful food companion from Twiggy.</p>
        <form onSubmit={submit}>
          <label>Email<input type="email" autoComplete="email" required value={form.email} onChange={update("email")} /></label>
          <label>Password<input type="password" autoComplete={signupMode ? "new-password" : "current-password"} minLength={signupMode ? 10 : undefined} required value={form.password} onChange={update("password")} /></label>
          {signupMode && <>
            <label>Your name<input value={form.name} onChange={update("name")} placeholder="Name" /></label>
            <div className="form-row">
              <label>City<select value={form.city} onChange={update("city")}>{["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"].map((city) => <option key={city}>{city}</option>)}</select></label>
              <label>Diet<select value={form.diet} onChange={update("diet")}><option value="veg">Vegetarian</option><option value="jain">Jain</option><option value="eggetarian">Eggetarian</option><option value="nonveg">Non-veg</option></select></label>
            </div>
            <div className="form-row">
              <label>Default budget (₹)<input type="number" min="1" value={form.budget} onChange={update("budget")} /></label>
              <label>Allergens<input value={form.allergens} onChange={update("allergens")} placeholder="e.g. peanuts, dairy" /></label>
            </div>
          </>}
          {error && <p className="form-error">{error}</p>}
          <button className="primary full" type="submit">{signupMode ? "Create your account" : "Log in"} <span>→</span></button>
        </form>
        <button className="link-button" onClick={() => setSignupMode((mode) => !mode)}>{signupMode ? "Already have an account? Log in" : "New to Twiggy? Create an account"}</button>
      </div>
    </main>
  );
}

function App() {
  const [token, setToken] = useState(localStorage.getItem("twiggy-token"));
  const [profile, setProfile] = useState(null);
  const [messages, setMessages] = useState([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [cart, setCart] = useState({ items: [], subtotal: 0 });
  const [order, setOrder] = useState(null);
  const [trace, setTrace] = useState([]);
  const threadId = useRef(crypto.randomUUID());
  const bottomRef = useRef(null);
  const textareaRef = useRef(null);

  useEffect(() => {
    if (!token) return;
    fetch(`${API}/api/profile`, { headers: { authorization: `Bearer ${token}` } })
      .then(async (response) => {
        if (!response.ok) throw new Error("Session expired");
        return response.json();
      })
      .then((data) => { setProfile(data); return fetch(`${API}/api/cart`, { headers: { authorization: `Bearer ${token}` } }); })
      .then((response) => response?.json())
      .then((data) => { if (data) setCart(data); })
      .catch(() => { localStorage.removeItem("twiggy-token"); setToken(null); });
  }, [token]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, trace]);

  async function sendMessage(rawText) {
    const text = rawText.trim();
    if (!text || busy) return;
    setBusy(true);
    setDraft("");
    setTrace([]);
    setMessages((items) => [...items, { role: "user", text }, { role: "assistant", text: "", streaming: true }]);
    try {
      const response = await fetch(`${API}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: text, threadId: threadId.current }),
      });
      if (!response.ok || !response.body) {
        const detail = await response.json().catch(() => ({}));
        throw new Error(detail.error || "Genie couldn't respond. Try again.");
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let reply = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const records = buffer.split("\n\n");
        buffer = records.pop() || "";
        for (const record of records) {
          const line = record.split("\n").find((part) => part.startsWith("data: "));
          if (!line) continue;
          const event = JSON.parse(line.slice(6));
          if (event.type === "text") {
            reply += event.text;
            setMessages((items) => {
              const next = [...items];
              next[next.length - 1] = { role: "assistant", text: reply, streaming: true };
              return next;
            });
          } else if (event.type === "tool_call" || event.type === "tool_result" || event.type === "tool_error") {
            setTrace((items) => [...items, event]);
            if (event.type === "tool_result" && event.name === "view_cart") setCart(event.result);
            if (event.type === "tool_result" && event.name === "add_to_cart") setCart(event.result);
            if (event.type === "tool_result" && event.name === "preview_order") setCart({ ...event.result, items: event.result.items || [] });
            if (event.type === "tool_result" && event.name === "place_order") { setOrder(event.result); setCart({ items: [], subtotal: 0 }); }
            if (event.type === "tool_result" && ["track_order", "cancel_order"].includes(event.name)) setOrder(event.result);
          } else if (event.type === "error") {
            throw new Error(event.message);
          }
        }
      }
      setMessages((items) => {
        const next = [...items];
        next[next.length - 1] = { role: "assistant", text: reply || "I couldn't complete that request.", streaming: false };
        return next;
      });
    } catch (error) {
      setMessages((items) => {
        const next = [...items];
        next[next.length - 1] = { role: "assistant", text: error.message, streaming: false };
        return next;
      });
    } finally {
      setBusy(false);
      textareaRef.current?.focus();
    }
  }

  if (!token) return <Auth onLogin={(newToken, data) => { setToken(newToken); setProfile(data); }} />;

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="wordmark" href="#"><span className="brand-mark small">t</span> twiggy <span className="wordmark-dot">/</span> <b>genie</b></a>
        <div className="topbar-right">
          <span className="city-pill"><span className="status-dot" />{profile?.city || "Your city"}</span>
          <button className="avatar" title="Log out" onClick={() => { localStorage.removeItem("twiggy-token"); setToken(null); setMessages([]); }}> {profile?.name?.slice(0, 1) || "G"} </button>
        </div>
      </header>
      <div className="workspace">
        <section className="chat-column">
          <div className="chat-heading">
            <div><p className="eyebrow">YOUR PERSONAL FOOD AGENT</p><h1>What sounds good?</h1><p className="muted">Tell Genie what you’re craving. It’ll take care of the details.</p></div>
            <div className="sparkle">✳</div>
          </div>
          <div className="conversation">
            {messages.length === 0 && <div className="welcome">
              <div className="welcome-orb">✳</div>
              <h2>Hey{profile?.name ? `, ${profile.name.split(" ")[0]}` : ""}. What can I find for you?</h2>
              <p>Diet, allergies, budget, timing — just tell me what matters.</p>
              <div className="suggestions">{starterPrompts.map((prompt) => <button key={prompt} onClick={() => sendMessage(prompt)}>{prompt}<span>↗</span></button>)}</div>
            </div>}
            {messages.map((message, index) => <div className={`message-row ${message.role}`} key={index}>
              {message.role === "assistant" && <div className="message-avatar">✳</div>}
              <div className={`bubble ${message.role}`}>{message.text || (message.streaming ? <span className="typing"><i /><i /><i /></span> : "")}</div>
            </div>)}
            {trace.length > 0 && <div className="trace">
              <div className="trace-title"><span className="trace-icon">⌘</span> Genie’s activity</div>
              {trace.map((event, index) => <div className={`trace-row ${event.type}`} key={index}>
                <span className="trace-status">{event.type === "tool_call" ? "↗" : event.type === "tool_error" ? "!" : "✓"}</span>
                <span>{event.name?.replaceAll("_", " ")}{event.type === "tool_call" ? "…" : event.type === "tool_error" ? ` — ${event.message}` : " complete"}</span>
              </div>)}
            </div>}
            {busy && <div className="message-row assistant"><div className="message-avatar">✳</div><div className="bubble assistant"><span className="typing"><i /><i /><i /></span></div></div>}
            <div ref={bottomRef} />
          </div>
          <form className="composer" onSubmit={(event) => { event.preventDefault(); sendMessage(draft); }}>
            <textarea ref={textareaRef} rows="1" value={draft} disabled={busy} onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); sendMessage(draft); } }} placeholder="Tell Genie what you’re craving…" />
            <div className="composer-bottom"><span>Genie checks your dietary needs before anything goes in your cart.</span><button className="send-button" type="submit" disabled={!draft.trim() || busy} aria-label="Send">↑</button></div>
          </form>
          <p className="fine-print">Your order is never placed without your confirmation.</p>
        </section>
        <aside className="cart-column">
          <div className="cart-header"><div><p className="eyebrow">YOUR ORDER</p><h2>Cart preview</h2></div><span className="cart-count">{cart.items?.reduce((sum, item) => sum + (item.quantity || 0), 0) || 0}</span></div>
          {cart.items?.length ? <div className="cart-content">
            <div className="cart-restaurant">{cart.items[0]?.restaurantName || cart.restaurant?.name || "Your selection"}<span>Delivery</span></div>
            <div className="cart-items">{cart.items.map((item, index) => <div className="cart-item" key={`${item.dishId || item.name}-${index}`}><div><strong>{item.name}</strong><small>{item.quantity} × ₹{item.unitPrice ?? Math.round((item.lineTotal || 0) / item.quantity)}</small></div><strong>₹{item.lineTotal ?? item.subtotal}</strong></div>)}</div>
            <div className="cart-total"><span>Subtotal</span><strong>₹{cart.subtotal || 0}</strong></div>
            {cart.delivery_eta_minutes && <div className="eta-row"><span>◷ &nbsp;Estimated arrival</span><b>{cart.delivery_eta_minutes} min</b></div>}
            {cart.confirmation_id && <div className="confirm-hint"><span>✓</span> Preview ready. Say <b>“yes”</b> to confirm your order.</div>}
          </div> : <div className="cart-empty"><div className="empty-bag">⌑</div><h3>Your cart is waiting</h3><p>When Genie finds your next favourite, you’ll see it here before you order.</p></div>}
          <div className="cart-safety"><span>♡</span><div><b>Thoughtful by default</b><p>{profile?.diet ? `${profile.diet.charAt(0).toUpperCase()}${profile.diet.slice(1)} diet` : "Your preferences"}{profile?.allergens?.length ? ` · Avoids ${profile.allergens.join(", ")}` : ""}</p></div></div>
          {order && <div className="order-status"><span className="status-dot" /><div><b>Order {order.id} · {order.status.replaceAll("_", " ")}</b><p>Tracking updates as your order moves.</p></div></div>}
          <div className="cart-foot">A little more joy, delivered. <span>✳</span></div>
        </aside>
      </div>
    </main>
  );
}

function Root() {
  return <App />;
}

createRoot(document.getElementById("root")).render(<Root />);
