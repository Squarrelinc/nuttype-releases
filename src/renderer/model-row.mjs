// Which actions a Speech models row offers. A running download (or Download and use still loading the model, which main
// reports as `downloading` until it finishes) always shows Cancel first, even after Settings is reopened.
export function rowState(model, { downloading } = {}) {
  if (downloading === model.id) return 'busy';
  if (model.damaged) return 'damaged';
  if (model.selected) return 'selected';
  if (model.installed) return 'installed';
  return 'available';
}

// Wraps an async loader so only the newest call's result is used: an older reply that arrives late returns undefined.
export function latestOnly(load) {
  let newest = 0;
  return async (...args) => { const mine = ++newest, result = await load(...args); return mine === newest ? result : undefined; };
}
