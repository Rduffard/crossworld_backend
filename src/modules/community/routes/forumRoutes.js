const router = require("express").Router();
const { celebrate, Joi } = require("celebrate");
const { communityAuth: auth, optionalAuth } = require("../middleware/access");
const { limited } = require("../middleware/rateLimit");
const { reactionKinds } = require("../models/ForumState");
const forum = require("../controllers/forumController");

const id = Joi.string().hex().length(24).lowercase().required();
const pagination = { page: Joi.number().integer().min(1).max(1000), limit: Joi.number().integer().min(1).max(100) };
const space = { spaceId: id };
const member = { ...space, userId: id };
const resource = { resourceId: id };
const title = Joi.string().trim().min(2).max(140);
const text = (maximum) => Joi.string().trim().max(maximum);
const category = {
  name: text(60).min(2), description: text(300).allow(""),
  position: Joi.number().integer().min(0).max(1000), archived: Joi.boolean(), announcements: Joi.boolean(),
};
const check = (params, body, query) => celebrate({
  params: Joi.object(params),
  ...(body && { body: body.required() }),
  ...(query && { query: Joi.object(query) }),
});
const write = limited("forum-write", 90);
const manage = limited("forum-manage", 30);

router.get("/spaces/:spaceId/categories", optionalAuth, check(space), forum.categoryList);
router.post("/spaces/:spaceId/categories", auth, manage,
  check(space, Joi.object({ ...category, name: category.name.required() })), forum.categorySave);
router.patch("/spaces/:spaceId/categories/:categoryId", auth, manage,
  check({ ...space, categoryId: id }, Joi.object(category).min(1)), forum.categorySave);

router.get("/threads/:resourceId", optionalAuth, check(resource), forum.getThread);
router.patch("/threads/:resourceId", auth, write,
  check(resource, Joi.object({ title, body: text(5000).allow(""), updatedAt: Joi.date().iso() }).or("title", "body")), forum.editPost("thread"));
router.patch("/comments/:resourceId", auth, write,
  check(resource, Joi.object({ body: text(3000).min(1).required(), updatedAt: Joi.date().iso() })), forum.editPost("comment"));

router.put("/threads/:resourceId/subscription", auth, write, check(resource), forum.readOrSubscribe("subscription"));
router.delete("/threads/:resourceId/subscription", auth, write, check(resource), forum.readOrSubscribe("subscription"));
router.post("/threads/:resourceId/read", auth, limited("forum-read-state", 150), check(resource), forum.readOrSubscribe("read"));

for (const kind of ["thread", "comment"]) {
  const path = "/" + kind + "s/:resourceId";
  const reactionParams = { ...resource, kind: Joi.string().valid(...reactionKinds).required() };
  router.put(path + "/reactions/:kind", auth, write, check(reactionParams), forum.reaction(kind));
  router.delete(path + "/reactions/:kind", auth, write, check(reactionParams), forum.reaction(kind));
  router.post(path + "/report", auth, limited("forum-report", 15),
    check(resource, Joi.object({ reason: text(500).min(2).required() })), forum.report(kind));
}

router.get("/spaces/:spaceId/reports", auth,
  check(space, null, { ...pagination, status: Joi.string().valid("open", "resolved", "dismissed") }), forum.reviewList(false));
router.get("/spaces/:spaceId/moderation-log", auth, check(space, null, pagination), forum.reviewList(true));
router.patch("/spaces/:spaceId/reports/:reportId", auth, manage,
  check({ ...space, reportId: id }, Joi.object({
    status: Joi.string().valid("resolved", "dismissed").required(), note: text(500).allow(""),
  })), forum.adjudicate);

router.post("/spaces/:spaceId/members/:userId/restriction", auth, manage,
  check(member, Joi.object({
    action: Joi.string().valid("mute", "suspend", "clear").required(),
    durationMinutes: Joi.number().integer().min(1).max(43200),
  })), forum.restrictMember);
router.put("/spaces/:spaceId/members/:userId", auth, manage, check(member), forum.addMember);
router.post("/spaces/by-slug/:slug/request", auth, limited("forum-join-request", 10),
  check({ slug: Joi.string().pattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80).required() }), forum.requestBySlug);

module.exports = router;
