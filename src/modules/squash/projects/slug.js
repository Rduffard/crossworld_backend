const maxSlugLength = 63;
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const iconPattern = /^[a-z][a-z0-9-]{0,31}$/;
const colorPattern = /^#[\da-f]{6}$/i;

function slugFromName(name) {
  return name.normalize("NFKD").replace(/\p{Mark}/gu, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")
    .slice(0, maxSlugLength).replace(/-$/, "") || "project";
}

function withSuffix(slug, suffix) {
  const available = maxSlugLength - String(suffix).length - 1;
  return slug.slice(0, available).replace(/-$/, "") + "-" + suffix;
}

module.exports = { maxSlugLength, slugPattern, iconPattern, colorPattern, slugFromName, withSuffix };
