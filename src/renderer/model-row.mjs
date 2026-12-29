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

// Choices that overlap (Clean up with): the newest one asked reports its result. One that ends as no choice at all (Cancel
// in its dialog) gives the report back to the newest one asked before it that still waits for its answer.
export function newestChoice() {
  const waiting = new Map(); let count = 0, current = 0;
  return {
    ask(value) { waiting.set(current = ++count, value); return current; },
    reports: id => id === current,
    // none: it was no choice. Returns the value of the choice that reports again, when one does.
    end(id, none) { waiting.delete(id); if (none && id === current && waiting.size) { current = Math.max(...waiting.keys()); return waiting.get(current); } },
  };
}
