const { celebrate, Joi } = require("celebrate");
const { maxSlugLength, slugPattern, iconPattern, colorPattern } = require("./slug");

const slug = Joi.string().max(maxSlugLength).pattern(slugPattern).messages({
  "string.pattern.base": "Use lowercase letters, numbers and single hyphens between words for the project slug.",
});
const projectId = Joi.string().hex().length(24);
const metadata = {
  name: Joi.string().trim().min(2).max(80),
  description: Joi.string().allow("").max(1000),
  slug,
  icon: Joi.string().allow("").pattern(iconPattern),
  color: Joi.string().allow("").pattern(colorPattern),
  repoFullName: Joi.string().trim().allow("", null).pattern(/^[^/]+\/[^/]+$/).messages({
    "string.pattern.base": "repoFullName must be in format 'owner/repo'",
  }),
};

const validateCreateProject = celebrate({ body: Joi.object({ ...metadata, name: metadata.name.required() }).required() });
const validateProjectIdParam = celebrate({ params: Joi.object({ projectId: projectId.required() }) });
const validateUpdateProject = celebrate({ body: Joi.object(metadata).min(1).required() });
const validateProjectSlugParam = celebrate({ params: Joi.object({ slug: slug.required() }) });
const validateSlugQuery = celebrate({ query: Joi.object({ slug: slug.required(), projectId }) });

module.exports = {
  validateCreateProject,
  validateProjectIdParam,
  validateUpdateProject,
  validateProjectSlugParam,
  validateSlugQuery,
};
