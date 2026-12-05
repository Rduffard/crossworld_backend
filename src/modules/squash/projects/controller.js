const Project = require("./model");
const { access, expose, projectFilter, roleFor } = require("../access");
const { slugFromName, withSuffix } = require("./slug");
const ConflictError = require("../../../core/errors/conflict-error");
const NotFoundError = require("../../../core/errors/not-found-error");

const slugConflict = error => error.code === 11000 && error.keyPattern?.slug === 1;
const slugUnavailable = () => new ConflictError("That project slug is already in use.");

async function getProjects(req, res) {
  const projects = await Project.find(projectFilter(req.user._id)).select("-accessHistory").sort({ updatedAt: -1 }).lean();
  res.send(projects.filter(project => expose(project, req.user._id).role).map(project => expose(project, req.user._id)));
}

async function createProject(req, res) {
  const { slug, repoFullName, ...metadata } = req.body;
  const fields = { ...metadata, repoFullName: repoFullName || undefined, owner: req.user._id, members: [req.user._id] };
  const suggested = slug || slugFromName(fields.name);
  await Project.init();
  for (let suffix = 1; ; suffix += 1) {
    try {
      const project = await Project.create({ ...fields, slug: suffix === 1 ? suggested : withSuffix(suggested, suffix) });
      return res.status(201).send(expose(project.toObject(), req.user._id));
    } catch (error) {
      if (!slugConflict(error)) throw error;
      if (slug) throw slugUnavailable();
    }
  }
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
  if (metadata.slug) await Project.init();
  const updated = await Project.findOneAndUpdate(
    { _id: req.params.projectId, owner: req.user._id, archivedAt: null }, changes, { new: true, runValidators: true },
  ).select("-accessHistory").lean().catch(error => {
    if (slugConflict(error)) throw slugUnavailable();
    throw error;
  });
  if (!updated) {
    await access(req.params.projectId, req.user._id, "editProject");
    return res.sendStatus(409);
  }
  res.send(expose(updated, req.user._id));
}

async function getProjectBySlug(req, res) {
  const project = await Project.findOne({ slug: req.params.slug, ...projectFilter(req.user._id) })
    .select("-accessHistory").lean();
  if (!project || !roleFor(project, req.user._id)) throw new NotFoundError("Project not found");
  res.send(expose(project, req.user._id));
}

async function getSlugAvailability(req, res) {
  const { slug, projectId } = req.query;
  if (projectId) await access(projectId, req.user._id, "administer");
  const filter = { slug, ...(projectId && { _id: { $ne: projectId } }) };
  res.send({ available: !await Project.exists(filter) });
}

module.exports = { getProjects, createProject, getProjectById, updateProject, getProjectBySlug, getSlugAvailability };
