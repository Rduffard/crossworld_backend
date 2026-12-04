const router = require("express").Router();
const auth = require("../../../core/middleware/auth");
const { access, projectFilter, roleFor } = require("../access");
const Project = require("../projects/model");
const { Graph } = require("../work/model");

// The dashboard and the published Operations embed read this projection.
router.get("/", auth, async (req, res) => {
  const actor = req.user._id;
  const projects = req.query.projectId ? [(await access(req.query.projectId, actor)).project]
    : (await Project.find(projectFilter(actor), "owner members memberRoles").lean()).filter(project => roleFor(project, actor));
  const graphs = await Graph.find({ _id: { $in: projects.map(project => project._id) } }, "items").lean();
  res.send(graphs.flatMap(graph => graph.items.filter(item => item.type === "bug" && !item.archivedAt && !item.removedAt)
    .map(({ id, title, priority, status, description, updatedAt, createdAt }) =>
      ({ _id: id, title, priority, status, description, updatedAt, createdAt, projectId: graph._id }))));

});

module.exports = router;
