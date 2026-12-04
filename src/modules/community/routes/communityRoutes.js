const router = require("express").Router();

router.use((_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});

const { communityAuth: auth, optionalAuth } = require("../middleware/access");
const { limited } = require("../middleware/rateLimit");
const {
  approveMember,
  banMember,
  createComment,
  createSpace,
  createThread,
  deleteComment,
  deleteSpace,
  deleteThread,
  demoteMember,
  getSpace,
  joinSpace,
  listComments,
  listMembers,
  listSpaces,
  listThreads,
  moderateThread,
  promoteMember,
  removeMember,
  requestSpaceAccess,
  updateSpace,
} = require("../controllers/communityController");
const {
  validateCreateComment,
  validateCreateSpace,
  validateCreateThread,
  validateDeleteComment,
  validateDeleteThread,
  validateMemberAction,
  validateModerateThread,
  validateSpaceId,
  validateSpaceMemberTarget,
  validateSpacesQuery,
  validateSpaceSlug,
  validateSpaceThreads,
  validateThreadComments,
  validateUpdateSpace,
} = require("../validators");

router.get("/spaces", optionalAuth, validateSpacesQuery, listSpaces);
router.get("/spaces/:slug", optionalAuth, validateSpaceSlug, getSpace);
router.post("/spaces", auth, limited("space-create", 5), validateCreateSpace, createSpace);
router.patch("/spaces/:spaceId", auth, limited("space-management", 30), validateUpdateSpace, updateSpace);
router.delete("/spaces/:spaceId", auth, limited("space-management", 30), validateSpaceId, deleteSpace);

router.post("/spaces/:spaceId/join", auth, validateMemberAction, joinSpace);
router.post("/spaces/:spaceId/request", auth, validateMemberAction, requestSpaceAccess);
router.get("/spaces/:spaceId/members", auth, validateMemberAction, listMembers);
router.post("/spaces/:spaceId/members/:userId/approve", auth, validateSpaceMemberTarget, approveMember);
router.post("/spaces/:spaceId/members/:userId/promote", auth, validateSpaceMemberTarget, promoteMember);
router.post("/spaces/:spaceId/members/:userId/demote", auth, validateSpaceMemberTarget, demoteMember);
router.post("/spaces/:spaceId/members/:userId/ban", auth, validateSpaceMemberTarget, banMember);
router.delete("/spaces/:spaceId/members/:userId", auth, validateSpaceMemberTarget, removeMember);

router.get("/spaces/:spaceId/threads", optionalAuth, validateSpaceThreads, listThreads);
router.post("/spaces/:spaceId/threads", auth, limited("forum-create-thread", 20), validateCreateThread, createThread);
router.patch("/threads/:threadId/moderation", auth, validateModerateThread, moderateThread);
router.delete("/threads/:threadId", auth, validateDeleteThread, deleteThread);

router.get("/threads/:threadId/comments", optionalAuth, validateThreadComments, listComments);
router.post("/threads/:threadId/comments", auth, limited("forum-create-reply", 60), validateCreateComment, createComment);
router.delete("/comments/:commentId", auth, validateDeleteComment, deleteComment);
router.use(require("./forumRoutes"));
router.use(require("./communicationRoutes"));

module.exports = router;
