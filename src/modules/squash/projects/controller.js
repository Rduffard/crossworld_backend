const Project = require("./model");
const { access, expose, projectFilter } = require("../access");

async function getProjects(req, res) {
  const projects = await Project.find(projectFilter(req.user._id)).select("-accessHistory").sort({ updatedAt: -1 }).lean();
  res.send(projects.filter(project => expose(project, req.user._id).role).map(project => expose(project, req.user._id)));
}

async function createProject(req, res) {
  const { name, description = "", repoFullName } = req.body;
  const project = await Project.create({ name, description, repoFullName, owner: req.user._id, members: [req.user._id] });
  res.status(201).send(expose(project.toObject(), req.user._id));
}

async function getProjectById(req, res) {
  const { project } = await access(req.params.projectId, req.user._id);
  res.send(expose(project, req.user._id));
}

async function updateProject(req, res) {
  await access(req.params.projectId, req.user._id, "editProject");
  const { repoFullName, ...metadata } = req.body;
  const changes = { $set: metadata };
  if (repoFullName === "" || repoFullName === null) changes.$unset = { repoFullName: 1 };
  else if (repoFullName !== undefined) changes.$set.repoFullName = repoFullName;
  const updated = await Project.findOneAndUpdate(
    { _id: req.params.projectId, owner: req.user._id, archivedAt: null }, changes, { new: true, runValidators: true },
  ).select("-accessHistory").lean();
  if (!updated) {
    await access(req.params.projectId, req.user._id, "editProject");
    return res.sendStatus(409);
  }
  res.send(expose(updated, req.user._id));
}

module.exports = { getProjects, createProject, getProjectById, updateProject };
