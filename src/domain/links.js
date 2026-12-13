/** The value at a dotted path, or undefined when any step is missing. */
const at = (item, path) => path.split('.').reduce((value, key) => value?.[key], item);

/**
 * Leaves out entries whose required links did not resolve: a populated reference is null when the
 * document it points to is gone. Such an entry cannot be shown or acted on, so lists never send it.
 */
export const withLinks = (list, ...paths) => list.filter((item) => paths.every((path) => at(item, path) != null));
