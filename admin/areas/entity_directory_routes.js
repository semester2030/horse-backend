'use strict';

function registerAdminEntityDirectoryRoutes(router, deps) {
  const { ctx, loadUser, loadUsers, logAudit, requireAdminAuth, requirePerm } = deps;
router.get(
    '/professional-entities',
    requireAdminAuth,
    requirePerm('entities:admin'),
    async (req, res, next) => {
      try {
      const entityMap = ctx.domainStore
        ? await ctx.domainStore.readMap('professionalEntities')
        : (ctx.store.professionalEntities || new Map());
      const owners = new Map((await loadUsers(ctx)).map((user) => [String(user.id), user]));
      const entities = [...entityMap.values()].map((e) => {
        const owner = owners.get(String(e.ownerUserId));
        return {
          entityId: e.id,
          ownerUserId: e.ownerUserId,
          publicSlug: e.publicSlug,
          displayName: e.displayName,
          publicationStatus: e.publicationStatus || 'draft',
          version: e.version || 1,
          city: e.city || '',
          entityType: e.entityType || '',
          hasLogo: Boolean(e.logoUrl),
          createdAt: e.createdAt,
          updatedAt: e.updatedAt,
          ownerMeta: owner
            ? {
                accountRole: owner.accountRole || null,
                name: owner.name || null,
                emailHint: owner.email
                  ? String(owner.email).replace(/(.{2}).+(@.+)/, '$1***$2')
                  : null,
                phoneHint: owner.phone
                  ? `***${String(owner.phone).slice(-4)}`
                  : null,
              }
            : null,
        };
      });
      res.json({ entities });
      } catch (err) {
        next(err);
      }
    },
  );

}

module.exports = { registerAdminEntityDirectoryRoutes };
