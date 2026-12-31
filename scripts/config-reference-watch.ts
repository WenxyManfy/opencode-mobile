// ConfigWatch.inputs already recognizes substitutions, but the mobile entries
// watcher only receives events for names in the plan. Keep the root watch intact.
export function configReferenceWatch(source: string) {
  const load =
    "const globalSupplementary = sources.global ? yield* loadDirectory(sources.global, references).pipe(Effect.orDie) : [];"
  const state = "sources: effective,\n      targets,\n      isInput: inputs2(effective, references, targets)"
  const plan = "const plan = plan3(sources, targets);"
  const names = source.match(
    /Effect\.forEach\((\w+), \(file\) => loadFile\(path\.join\(directory, file\), references\)\)/,
  )?.[1]
  if (!names || [load, state, plan].some((hook) => source.split(hook).length !== 2))
    throw Error("Review OpenCode config reference watches")

  // Only the global loader contributes extra watches, not virtual, managed or
  // project inputs. The cap limits native handles, never substitution or isInput.
  return source
    .replace(
      load,
      `const globalInputs = new Set;
    ${load.replace("references", "globalInputs")}
    const watchFiles = [];
    for (const file of globalInputs) {
      references.add(file);
      if (watchFiles.length >= 64 || !FSUtil.contains(sources.global, path.dirname(file))) continue;
      if (!${names}.includes(path.relative(sources.global, file))) watchFiles.push(file);
    }`,
    )
    .replace(state, state.replace("sources: effective", "sources: { ...effective, watchFiles }"))
    .replace(
      plan,
      `${plan}
    for (const [parent, files] of Map.groupBy(sources.watchFiles, (file) => path.dirname(file))) {
      const target = { path: parent, type: "entries", names: files.map((file) => path.basename(file)).toSorted() };
      plan.set(JSON.stringify(target), target);
    }`,
    )
}
