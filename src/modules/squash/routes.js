const router = require("express").Router();

const bugRoutes = require("./bugs/routes");
const projectRoutes = require("./projects/routes");
const commentRoutes = require("./comments/routes");

router.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  res.vary("Authorization");
  next();
});

router.use("/bugs", bugRoutes);
router.use("/projects/:projectId/work", require("./work/routes"));
router.use("/projects", projectRoutes);
router.use("/comments", commentRoutes);

module.exports = router;
