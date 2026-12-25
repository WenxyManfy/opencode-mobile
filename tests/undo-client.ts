import assert from "node:assert/strict"
import { events, request, type Endpoint } from "./chat-client"
import { projectSession } from "./project-client"

// A test-only agent edits a disposable Git checkout with a single approved command.
export const initialFiles = {
  ".gitattributes": "*.txt text eol=lf\n",
  ".gitignore": "ignored.tmp\n",
  "edit.txt": "Строка до изменения\n",
  "remove.txt": "Удаляемый файл\n",
  "ignored.tmp": "local data\n",
  "edit-fixture.mjs": `import { unlinkSync, writeFileSync } from 'node:fs'
writeFileSync('edit.txt', 'Изменено\\n')
writeFileSync('new.txt', 'Создано\\n')
unlinkSync('remove.txt')
writeFileSync('ignored.tmp', 'modified local data\\n')
`,
}

export async function undoCheck(
  api: Endpoint,
  directory: string,
  read: (file: string) => string | undefined,
) {
  const query = `location%5Bdirectory%5D=${encodeURIComponent(directory)}`
  const { id, projectID } = await projectSession(api, directory)
  const route = `session/${id}`
  const stream = await events(api)
  try {
    await (await request(api, `${route}/prompt`, { text: "save-undo" })).arrayBuffer()
    await stream.next("permission.asked")
    const list = (await (await request(api, `${route}/permission`)).json()).data
    assert.equal(list.length, 1)
    assert.ok(JSON.stringify(list[0]).includes("edit-fixture.mjs"))
    await request(api, `${route}/permission/${list[0].id}/reply`, {
      decision: "once",
    })
    await stream.next("session.execution.succeeded")
    await (await request(api, `experimental/${route}/wait`, {})).arrayBuffer()
  } finally {
    stream.close()
  }
  const get = async (path: string) => (await (await request(api, path)).json()).data
  const messages = await get(`${route}/message?order=asc`)
  const tool = messages
    .flatMap((m: { content?: unknown[] }) => m.content ?? [])
    .find((t: { type: string; name: string }) => t.type === "tool" && t.name === "shell")
  assert.equal(tool?.state?.status, "completed")
  assert.equal(tool.state.metadata?.exit, 0, JSON.stringify(tool.state.content).slice(0, 400))
  const changed = () => {
    assert.equal(read("edit.txt"), "Изменено\n")
    assert.equal(read("new.txt"), "Создано\n")
    assert.equal(read("remove.txt"), undefined)
    assert.equal(read("ignored.tmp"), "modified local data\n")
  }
  changed()
  const files = (diff: { file: string }[]) => diff.map((d) => d.file).sort()
  const names = ["edit.txt", "new.txt", "remove.txt"]
  const working = async () => files(await get(`vcs/diff?${query}&mode=working&untracked=files`))
  assert.deepEqual(await working(), names)
  assert.deepEqual(files(await get(`${route}/diff`)), names)
  const messageID = messages.find((m: { type: string }) => m.type === "user")?.id
  assert.ok(messageID)
  // Desktop sends messageID alone. The audit set files explicitly. Check both contracts
  // against the same bytes and ensure a history-only rewind leaves all four files alone.
  const changes = await events(api)
  try {
    for (const options of [{ files: false }, { files: true }, {}]) {
      const undo = (await (await request(api, `${route}/revert/stage`, { messageID, ...options })).json())
        .data
      assert.equal(undo.messageID, messageID)
      // The visible Desktop rewind is optimistic. Check what the client actually learns over SSE.
      const staged = await changes.next("session.revert.staged")
      assert.equal(staged.sessionID, id)
      assert.equal(staged.revert?.messageID, messageID)
      assert.ok(Array.isArray(staged.revert?.files))
      assert.deepEqual(files(staged.revert.files), files(undo.files))
      if (options.files === false) {
        assert.deepEqual(undo.files, [])
        changed()
      } else {
        assert.deepEqual(files(undo.files), names)
        assert.equal(read("edit.txt"), initialFiles["edit.txt"])
        assert.equal(read("remove.txt"), initialFiles["remove.txt"])
        assert.equal(read("new.txt"), undefined)
        assert.equal(read("ignored.tmp"), "modified local data\n")
        assert.deepEqual(await working(), [])
      }
      await (await request(api, `${route}/revert`, undefined, "DELETE")).arrayBuffer()
      assert.equal((await changes.next("session.revert.cleared")).sessionID, id)
      changed()
      assert.deepEqual(await working(), names)
    }
  } finally {
    changes.close()
  }
  console.log(
    "Git: session diff, history-only rewind, explicit and default undo/redo, SSE file list; ignored file preserved",
  )
  const list = async () =>
    (await (await request(api, `worktree?projectID=${encodeURIComponent(projectID)}`)).json()) as {
      directory: string
    }[]
  const before = await list()
  const tree = (await (
    await request(api, "worktree", {
      projectID,
      from: directory,
      name: "fixture-copy",
    })
  ).json()) as { directory: string }
  assert.ok(tree.directory && tree.directory !== directory)
  assert.ok((await list()).some((row) => row.directory === tree.directory))
  const copy = `location%5Bdirectory%5D=${encodeURIComponent(tree.directory)}`
  // Opening the copy starts a separate, asynchronous Git discovery. Let its first read
  // finish before asking Git to remove the directory the child process is working in.
  assert.equal(await (await request(api, `fs/read/edit.txt?${copy}`)).text(), initialFiles["edit.txt"])
  // Git creates a detached HEAD here: no branch change event is expected. Check the
  // provider directly, with a bounded backoff while plugins for this location load.
  let vcs = await get(`vcs?${copy}`)
  for (let i = 0; i < 12 && !vcs.provider; i++) {
    await new Promise((done) => setTimeout(done, Math.min(50 * 2 ** i, api.timeout ? 5000 : 1000)))
    vcs = await get(`vcs?${copy}`)
  }
  assert.equal(vcs.provider, "git")
  assert.ok(!vcs.branch.current)
  assert.deepEqual(await get(`vcs/status?${copy}`), [])
  assert.equal(
    (await request(api, "worktree", { projectID, directory: tree.directory, force: false }, "DELETE")).status,
    204,
  )
  assert.deepEqual(await list(), before)
  changed()
  console.log("Git: created, read and removed an independent worktree")
  return id
}
