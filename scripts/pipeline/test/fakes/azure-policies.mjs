// What Azure DevOps answers when it is asked for branch policies, at its two addresses. `/policy/configurations` takes a
// policyType and ignores a repositoryId and refName: it gives every policy of the project. `/git/policy/configurations`
// gives the ones that apply to a branch of a repository, those defined for every repository or for a prefix of branches
// included. Docs read 2026-12-30: https://learn.microsoft.com/rest/api/azure/devops/policy/configurations/list and
// .../azure/devops/git/policy-configurations/get.
const ofType = (p, type) => !type || p.type?.id === type;
const covers = (scope, repositoryId, refName) => (!scope.repositoryId || scope.repositoryId === repositoryId) && (scope.matchKind === 'Prefix' ? refName.startsWith(scope.refName) : scope.refName === refName);

export const projectPolicies = (list, q) => list.filter((p) => ofType(p, q.get('policyType')));
export const branchPolicies = (list, q) => projectPolicies(list, q).filter((p) => p.settings.scope.some((s) => covers(s, q.get('repositoryId'), q.get('refName'))));
