const router = require("express").Router();
const { celebrate, Joi, Segments } = require("celebrate");
const { communityAuth, optionalAuth } = require("../middleware/access");
const { getChatContext, idOf } = require("../services/communicationScope");
const chat = require("../services/communications");
const profiles = require("../services/profiles");
const notifications = require("../services/notifications");
const { channelPresence, emitCommunityEvent } = require("../sockets/communitySocket");
const { audit, reportContent } = require("../services/forumState");
const NotFoundError = require("../../../core/errors/not-found-error");

const objectId = () => Joi.string().hex().length(24).lowercase();
const params = (...keys) => Joi.object(Object.fromEntries(keys.map((key) => [key,
  (key === "reaction" ? Joi.string().valid(...chat.reactionKeys) : objectId()).required(),
])));
const search = () => Joi.string().trim().max(80).allow("");
const text = (max) => Joi.string().trim().min(1).max(max);
const maxMessages = Joi.number().integer().min(1).max(80).default(35);
const check = (keys, query, body) => celebrate({
  ...(keys.length ? { [Segments.PARAMS]: params(...keys) } : {}),
  ...(query ? { [Segments.QUERY]: query } : {}),
  ...(body ? { [Segments.BODY]: body.required() } : {}),
});

const channelParams = ["spaceId", "channelId"];
const messageParams = [...channelParams, "messageId"];
const channelFields = {
  name: text(60).min(2),
  description: Joi.string().trim().max(300).allow(""),
  position: Joi.number().integer().min(0).max(1000),
  archived: Joi.boolean(),
};
const buckets = new Map();

function limited(action, limit) {
  return (req, _res, next) => {
    const now = Date.now();
    const key = action + ":" + idOf(req.user);
    if (buckets.size >= 10_000) {
      for (const [entry, bucket] of buckets) if (bucket.until <= now) buckets.delete(entry);
      if (buckets.size >= 10_000 && !buckets.has(key)) {
        return next(Object.assign(new Error("Community is busy. Try again shortly."), { statusCode: 429 }));
      }
    }
    const existing = buckets.get(key);
    const bucket = existing?.until > now ? existing : { count: 0, until: now + 60_000 };
    if (bucket.count >= limit) {
      return next(Object.assign(new Error("Too many requests. Try again shortly."), { statusCode: 429 }));
    }
    bucket.count += 1;
    buckets.set(key, bucket);
    next();
  };
}

const writing = limited("writes", 120);
const sending = limited("messages", 45);
const managing = limited("management", 30);
const reporting = limited("reports", 15);
const reading = limited("reads", 360);
const account = communityAuth;
const context = (req) => getChatContext(req.user, req.params.spaceId, req.params.channelId);

function messageChanged({ spaceId, channelId }, message, action) {
  emitCommunityEvent({
    eventName: "community:messageChanged",
    channelId,
    spaceId,
    senderId: message.author?._id,
    payload: { spaceId, channelId, messageId: idOf(message), action },
  });
}

function channelsChanged(spaceId, channel) {
  emitCommunityEvent({
    eventName: "community:channelsChanged", spaceId,
    payload: { spaceId, channelId: idOf(channel) },
  });
}

router.get("/spaces/:spaceId/channels", account, reading,
  check(["spaceId"], Joi.object({ q: search(), manage: Joi.boolean() })), async (req, res) => {
    res.send(await chat.listChannels(req.user, req.params.spaceId, req.query));
  });
router.post("/spaces/:spaceId/channels", account, managing,
  check(["spaceId"], null, Joi.object({ ...channelFields, name: channelFields.name.required() })), async (req, res) => {
    const channel = await chat.saveChannel(req.user, req.params.spaceId, null, req.body);
    channelsChanged(req.params.spaceId, channel);
    res.status(201).send(channel);
  });
router.patch("/spaces/:spaceId/channels/:channelId", account, managing,
  check(channelParams, null, Joi.object(channelFields).min(1)), async (req, res) => {
    const channel = await chat.saveChannel(req.user, req.params.spaceId, req.params.channelId, req.body);
    channelsChanged(req.params.spaceId, channel);
    res.send(channel);
  });

const channelPath = "/spaces/:spaceId/channels/:channelId";
const messages = channelPath + "/messages";
const messagePath = messages + "/:messageId";

router.get(messages, account, reading, check(channelParams, Joi.object({
  before: objectId(), after: objectId(), q: search(), limit: maxMessages,
}).oxor("before", "after")), async (req, res) => {
  res.send(await chat.listMessages(req.user, await context(req), req.query));
});
router.post(messages, account, sending, check(channelParams, null, Joi.object({
  body: text(4000).required(),
  clientId: Joi.string().pattern(/^[A-Za-z0-9_-]{12,80}$/).required(),
  replyTo: objectId().allow(null),
  mentions: Joi.array().items(objectId()).max(10),
})), async (req, res) => {
  const scope = await context(req);
  const result = await chat.createMessage(req.user, scope, req.body);
  if (result.created) messageChanged(scope, result.message, "created");
  res.status(result.created ? 201 : 200).send(result.message);
});
router.get(messagePath, account, reading, check(messageParams), async (req, res) => {
  res.send(await chat.getMessage(req.user, await context(req), req.params.messageId));
});
router.patch(messagePath, account, writing,
  check(messageParams, null, Joi.object({
    body: text(4000).required(), updatedAt: Joi.date().iso(), revision: Joi.number().integer().min(1),
  })), async (req, res) => {
    const scope = await context(req);
    const { message } = await chat.changeMessage(req.user, scope, req.params.messageId, req.body, false);
    messageChanged(scope, message, "updated");
    res.send(message);
  });
router.delete(messagePath, account, writing, check(messageParams), async (req, res) => {
  const scope = await context(req);
  const { message, moderator } = await chat.changeMessage(req.user, scope, req.params.messageId, {}, true);
  if (moderator) {
    await audit({ actor: req.user, spaceId: scope.spaceId, action: "message.removed", targetId: message._id });
    if (message.author) {
      await notifications.notify({
        recipients: [message.author._id],
        actorId: req.user._id,
        type: "moderation",
        spaceId: scope.spaceId,
        channelId: scope.channelId,
        targetId: message._id,
      }).catch(() => console.error("Community moderation notification could not reach storage"));
    }
  }
  messageChanged(scope, message, "deleted");
  res.send(message);
});
router.post(messagePath + "/report", account, reporting,
  check(messageParams, null, Joi.object({ reason: text(500).required() })), async (req, res) => {
    const scope = await context(req);
    const message = await chat.getMessage(req.user, scope, req.params.messageId);
    if (message.deletedAt) throw new NotFoundError("Message not found");
    const report = await reportContent({
      actor: req.user, spaceId: scope.spaceId, channelId: scope.channelId,
      kind: "message", targetId: message._id, reason: req.body.reason,
    });
    res.status(201).send(report);
  });

for (const [method, active] of [["put", true], ["delete", false]]) {
  router[method](messagePath + "/reactions/:reaction", account, writing,
    check([...messageParams, "reaction"]), async (req, res) => {
      const scope = await context(req);
      const message = await chat.changeReaction(req.user, scope, req.params.messageId, req.params.reaction, active);
      messageChanged(scope, message, "reaction");
      res.send(message);
    });
}
router.put(channelPath + "/read", account, writing,
  check(channelParams, null, Joi.object({ messageId: objectId().required() })), async (req, res) => {
    res.send(await chat.markChannelRead(req.user, await context(req), req.body.messageId));
  });
router.get(channelPath + "/presence", account, reading, check(channelParams), async (req, res) => {
  res.send(await channelPresence(await context(req)));
});

router.get("/spaces/:spaceId/profile-directory", account, reading,
  check(["spaceId"], Joi.object({ q: search() })), async (req, res) => {
    res.send(await profiles.profileDirectory(req.user, req.params.spaceId, req.query.q));
  });
router.get("/spaces/:spaceId/profiles/:userId", optionalAuth, check(["spaceId", "userId"]), async (req, res) => {
  res.send(await profiles.getProfile(req.user, req.params.spaceId, req.params.userId));
});
router.patch("/spaces/:spaceId/profile", account, writing,
  check(["spaceId"], null, Joi.object({ bio: Joi.string().trim().allow("").max(400).required() })), async (req, res) => {
    res.send(await profiles.setProfile(req.user, req.params.spaceId, req.body.bio));
  });
router.get("/spaces/:spaceId/blocks", account, check(["spaceId"]), async (req, res) => {
  res.send(await profiles.ownBlocks(req.user, req.params.spaceId));
});
for (const [method, active] of [["put", true], ["delete", false]]) {
  router[method]("/spaces/:spaceId/blocks/:userId", account, writing, check(["spaceId", "userId"]), async (req, res) => {
    await profiles.setBlock(req.user, req.params.spaceId, req.params.userId, active);
    res.sendStatus(204);
  });
}

router.get("/notifications", account, reading, check([], Joi.object({
  before: objectId(), limit: Joi.number().integer().min(1).max(60).default(24), unread: Joi.boolean(),
})), async (req, res) => {
  res.send(await notifications.listNotifications(req.user, req.query));
});
router.post("/notifications/read-all", account, writing, async (req, res) => {
  res.send(await notifications.changeNotification(req.user, null, "all"));
});
router.patch("/notifications/:id/read", account, writing, check(["id"]), async (req, res) => {
  res.send(await notifications.changeNotification(req.user, req.params.id, "read"));
});
router.delete("/notifications/:id", account, writing, check(["id"]), async (req, res) => {
  await notifications.changeNotification(req.user, req.params.id, "dismiss");
  res.sendStatus(204);
});
router.get("/notification-preferences", account, async (req, res) => {
  res.send(await notifications.getPreferences(req.user));
});
router.patch("/notification-preferences", account, writing,
  check([], null, Joi.object({
    replies: Joi.boolean(), mentions: Joi.boolean(), subscriptions: Joi.boolean(),
    moderation: Joi.boolean(), announcements: Joi.boolean(),
  }).min(1)), async (req, res) => {
    res.send(await notifications.setPreferences(req.user, req.body));
  });

module.exports = router;
