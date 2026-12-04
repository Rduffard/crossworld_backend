const CommunityThread = require("../models/CommunityThread");
const sharedAuth = require("../../../core/middleware/auth");
const { canCreateThread } = require("../middleware/access");
const { findVisibleSpace, getChatContext, idOf, isId } = require("../services/communicationScope");
const { blockedUserIds } = require("../services/profiles");
const { recoverMessageNotices } = require("../services/communications");
const { notificationEvents } = require("../services/notifications");

let namespace;
const stateBySocket = new WeakMap();
const maxRooms = 12;
const maxParticipants = 256;
const roomName = (scope) => scope.kind + ":" + scope.id;

function credentials(socket) {
  const header = socket.handshake.headers?.authorization;
  const authToken = socket.handshake.auth?.token;
  if (authToken && typeof authToken === "string" && authToken.length <= 4096) return "Bearer " + authToken;
  return typeof header === "string" && header.length <= 4120 && header.startsWith("Bearer ") ? header : "";
}

async function authenticate(authorization) {
  if (!authorization) return null;
  const request = { headers: { authorization } };
  return new Promise((resolve, reject) => {
    sharedAuth(request, null, (error) => {
      if (error || !isId(request.user?._id)) reject(new Error("Community session is unavailable"));
      else resolve(request.user);
    });
  });
}

function expire(socket) {
  if (!socket.connected) return;
  socket.emit("community:sessionExpired");
  socket.disconnect();
}

async function actorFor(socket) {
  const state = stateBySocket.get(socket);
  if (!state) throw new Error("Community session is unavailable");
  if (!state.subject) return null;
  if (!state.check) {
    state.check = authenticate(state.authorization).catch((error) => {
      expire(socket);
      throw error;
    }).finally(() => { state.check = null; });
  }
  return state.check;
}

async function authorize(actor, scope) {
  if (scope.kind === "channel") return getChatContext(actor, scope.spaceId, scope.id);
  if (scope.kind === "thread") {
    const thread = await CommunityThread.findOne({ _id: scope.id, deletedAt: null }).select("spaceId").lean();
    if (!thread || scope.spaceId && idOf(thread.spaceId) !== scope.spaceId) throw new Error("Discussion unavailable");
    scope.spaceId = idOf(thread.spaceId);
  }
  return findVisibleSpace(actor, scope.spaceId);
}

function leaveRoom(socket, scope) {
  const state = stateBySocket.get(socket);
  const room = roomName(scope);
  state?.scopes.delete(room);
  return socket.leave(room);
}

function audience(scope) {
  return [...(namespace?.adapter.rooms.get(roomName(scope)) ?? [])]
    .map((id) => namespace.sockets.get(id)).filter(Boolean);
}

async function scopedRecipient(socket, scope, sender) {
  const state = stateBySocket.get(socket);
  if (!state?.scopes.has(roomName(scope))) return false;
  try {
    const actor = await actorFor(socket);
    await authorize(actor, { ...scope });
    return !sender || !actor || !(await blockedUserIds(actor, scope.spaceId)).includes(sender);
  } catch {
    void leaveRoom(socket, scope);
    if (socket.connected) socket.emit("community:accessChanged", { spaceId: scope.spaceId, channelId: scope.kind === "channel" ? scope.id : undefined });
    return false;
  }
}

async function broadcast(scopes, event, payload, sender) {
  const recipients = new Map();
  for (const scope of scopes) {
    for (const socket of audience(scope)) {
      if (!recipients.has(socket.id)) recipients.set(socket.id, { socket, scope });
    }
  }
  await Promise.all([...recipients.values()].map(async ({ socket, scope }) => {
    if (await scopedRecipient(socket, scope, sender) && socket.connected) socket.emit(event, payload);
  }));
}

function allowed(state) {
  const now = Date.now();
  state.tokens = Math.min(30, state.tokens + (now - state.changedAt) / 300);
  state.changedAt = now;
  if (state.tokens < 1) return false;
  state.tokens -= 1;
  return true;
}

function scopeFor(kind, value) {
  if (kind === "channel") {
    if (!isId(value?.spaceId) || !isId(value?.channelId)) return null;
    return { kind, spaceId: value.spaceId.toLowerCase(), id: value.channelId.toLowerCase() };
  }
  if (!isId(value)) return null;
  return { kind, spaceId: kind === "space" ? value.toLowerCase() : null, id: value.toLowerCase() };
}

function presence(scope, userId, status) {
  if (scope.kind !== "channel" || !userId) return;
  const connected = audience(scope).filter((socket) => stateBySocket.get(socket)?.subject === userId).length;
  if (status === "connected" ? connected !== 1 : connected !== 0) return;
  void broadcast([scope], "community:presenceChanged", {
    spaceId: scope.spaceId, channelId: scope.id, userId, status,
  }, userId);
}

function registerCommunitySockets(io) {
  namespace = io.of("/community");
  const userSockets = new Map();
  const notifyViewer = ({ recipientId, actorId, spaceId, channelId, threadId }) => {
    for (const socket of userSockets.get(recipientId) ?? []) {
      void (async () => {
        const actor = await actorFor(socket);
        if (idOf(actor) !== recipientId) return;
        const scope = channelId ? { kind: "channel", id: channelId, spaceId } :
          threadId ? { kind: "thread", id: threadId, spaceId } : { kind: "space", id: spaceId, spaceId };
        await authorize(actor, scope);
        if (!(await blockedUserIds(actor, spaceId)).includes(actorId) && socket.connected) {
          socket.emit("community:notificationChanged");
        }
      })().catch(() => {});
    }
  };
  notificationEvents.on("changed", notifyViewer);
  let processingNotices = false;
  const noticeTimer = setInterval(async () => {
    if (processingNotices) return;
    processingNotices = true;
    try {
      await recoverMessageNotices();
    } catch {
      console.error("Community notification recovery could not reach storage");
    } finally {
      processingNotices = false;
    }
  }, 15_000);
  noticeTimer.unref();
  io.httpServer?.once("close", () => {
    clearInterval(noticeTimer);
    notificationEvents.off("changed", notifyViewer);
  });
  namespace.use(async (socket, next) => {
    try {
      const authorization = credentials(socket);
      if ((socket.handshake.auth?.token || socket.handshake.headers?.authorization) && !authorization) throw new Error();
      const actor = await authenticate(authorization);
      stateBySocket.set(socket, {
        authorization, subject: actor?._id, expiration: actor?.exp, scopes: new Map(),
        tokens: 30, changedAt: Date.now(), typingAt: 0, check: null,
      });
      next();
    } catch {
      next(new Error("Community session is unavailable"));
    }
  });

  namespace.on("connection", (socket) => {
    const state = stateBySocket.get(socket);
    if (state.subject) {
      if (!userSockets.has(state.subject)) userSockets.set(state.subject, new Set());
      const connections = userSockets.get(state.subject);
      connections.add(socket);
      if (connections.size > 8) {
        const oldest = connections.values().next().value;
        oldest.disconnect();
      }
    }
    const expiryTimer = state.expiration === undefined ? null :
      setTimeout(() => expire(socket), Math.max(0, state.expiration * 1000 - Date.now()));
    const revocationTimer = state.subject ? setInterval(() => void actorFor(socket).catch(() => {}), 30_000) : null;
    expiryTimer?.unref();
    revocationTimer?.unref();

    for (const kind of ["space", "thread", "channel"]) {
      const suffix = kind[0].toUpperCase() + kind.slice(1);
      socket.on("community:join" + suffix, async (value, callback) => {
        const ack = typeof callback === "function" ? callback : () => {};
        const scope = scopeFor(kind, value);
        if (!scope || !allowed(state)) return ack({ ok: false, error: "Subscription unavailable" });
        const room = roomName(scope);
        if (state.scopes.has(room)) {
          const known = state.scopes.get(room);
          if (kind === "channel" && known.spaceId !== scope.spaceId) return ack({ ok: false, error: "Subscription unavailable" });
          return ack(await scopedRecipient(socket, known) ? { ok: true } : { ok: false, error: "Subscription unavailable" });
        }
        if (state.scopes.size >= maxRooms || audience(scope).length >= maxParticipants) {
          return ack({ ok: false, error: "Subscription capacity reached" });
        }
        try {
          const actor = await actorFor(socket);
          await authorize(actor, scope);
          if (!socket.connected || state.scopes.size >= maxRooms || audience(scope).length >= maxParticipants) {
            return ack({ ok: false, error: "Subscription unavailable" });
          }
          state.scopes.set(room, scope);
          await socket.join(room);
          presence(scope, state.subject, "connected");
          return ack({ ok: true });
        } catch {
          return ack({ ok: false, error: "Subscription unavailable" });
        }
      });

      socket.on("community:leave" + suffix, async (value) => {
        const request = scopeFor(kind, value);
        if (!request) return;
        const scope = state.scopes.get(roomName(request));
        if (!scope || kind === "channel" && request.spaceId !== scope.spaceId) return;
        await leaveRoom(socket, scope);
        presence(scope, state.subject, "disconnected");
      });
    }

    socket.on("community:typing", async (value) => {
      const request = scopeFor("channel", value);
      const scope = request && state.scopes.get(roomName(request));
      if (!scope || scope.spaceId !== request.spaceId || !state.subject || typeof value.typing !== "boolean" ||
          !allowed(state) || (value.typing && Date.now() - state.typingAt < 900)) return;
      if (!await scopedRecipient(socket, scope)) return;
      if (value.typing) {
        try {
          const actor = await actorFor(socket);
          const { space } = await getChatContext(actor, scope.spaceId, scope.id);
          if (!await canCreateThread(actor, space)) return;
        } catch {
          return;
        }
      }
      state.typingAt = Date.now();
      await broadcast([scope], "community:typingChanged", { spaceId: scope.spaceId, channelId: scope.id,
        userId: state.subject, typing: value.typing, until: value.typing ? state.typingAt + 3500 : 0 }, state.subject);
    });

    socket.on("disconnect", () => {
      clearTimeout(expiryTimer);
      clearInterval(revocationTimer);
      if (state.subject) {
        const connections = userSockets.get(state.subject);
        connections?.delete(socket);
        if (!connections?.size) userSockets.delete(state.subject);
      }
      for (const scope of state.scopes.values()) presence(scope, state.subject, "disconnected");
      state.scopes.clear();
    });
  });

  return namespace;
}

function emitCommunityEvent({ eventName, payload, spaceId, threadId, channelId, senderId }) {
  if (!namespace || !spaceId) return;
  const scopes = [];
  if (channelId) {
    scopes.push({ kind: "channel", id: idOf(channelId), spaceId: idOf(spaceId) });
  } else {
    scopes.push({ kind: "space", id: idOf(spaceId), spaceId: idOf(spaceId) });
  }
  if (threadId) scopes.push({ kind: "thread", id: idOf(threadId), spaceId: idOf(spaceId) });
  const author = senderId ?? payload?.author?._id ?? payload?.author;
  void broadcast(scopes, eventName, payload, author ? idOf(author) : "");
}

async function channelPresence(context) {
  const scope = { kind: "channel", id: context.channelId, spaceId: context.spaceId };
  const blocked = await blockedUserIds(context.actorId, scope.spaceId);
  const checked = await Promise.all(audience(scope).map(async (socket) => {
    const userId = stateBySocket.get(socket)?.subject;
    return userId && !blocked.includes(userId) && await scopedRecipient(socket, scope) ? userId : null;
  }));
  return { userIds: [...new Set(checked.filter(Boolean))] };
}

module.exports = { registerCommunitySockets, emitCommunityEvent, channelPresence };
