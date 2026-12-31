// Only test processes preload this file. No network or provider account needed.
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init)
    if (
      r.url !== "https://provider.example/v1/chat/completions" ||
      r.headers.get("authorization") !== "Bearer local-test-key"
    ) {
      throw Error("Unexpected transport")
    }
    const body = (await r.json()) as {
      model: string
      stream: boolean
      messages: { role: string; content: unknown }[]
      tools?: { function: { name: string } }[]
    }
    if (body.model !== "test-chat" || !body.stream) throw Error("Unexpected model")
    const last = body.messages.at(-1)
    const task = JSON.stringify(last?.content ?? "").match(
      /save-(allow|deny|shell|search|undo|rune|crash)/,
    )?.[1]
    if (task && last?.role === "user") {
      const tools: [string, object][] = []
      if (task === "search") {
        tools.push(
          ["glob", { pattern: "src/*.txt" }],
          ["grep", { pattern: "Проект", include: "*.txt" }],
          ["read", { path: "src/Тест.txt" }],
        )
      } else if (task === "rune") {
        const code = `const file = await tools.rune.open_file({path:"src/Код.ts",startLine:1});
          const diff = await tools.rune.open_diff({path:"src/Код.ts",mode:"uncommitted",view:"unified"});
          return {file,diff};`
        tools.push(["execute", { code }])
      } else if (task === "crash") {
        // Hold the shell itself. On Windows the launcher of a separate executable can
        // report exit before that child writes its first byte, even with the gate closed.
        const command =
          process.platform === "win32"
            ? `Add-Content -Path actions.txt -Value x -NoNewline -Encoding ascii
for ($i=0; $i -lt 500 -and (Test-Path hold); $i++) { Start-Sleep -Milliseconds 20 }
Set-Content -Path finished -Value done`
            : `printf x >> actions.txt
i=0; while [ -f hold ] && [ "$i" -lt 500 ]; do sleep 0.02; i=$((i + 1)); done
printf done > finished`
        tools.push(["shell", { command }])
      } else if (task === "undo") {
        const runtime = process.platform === "win32" ? "bun.exe" : "bun"
        tools.push(["shell", { command: `${runtime} edit-fixture.mjs` }])
      } else if (task === "shell") {
        tools.push(["shell", { command: "echo agent-check > shell.txt" }])
      } else {
        tools.push(["write", { path: `${task}.txt`, content: "OpenCode" }])
      }
      const calls = tools.map(([name, args], index) => {
        if (!body.tools?.some((t) => t.function.name === name)) throw Error(`No ${name} tool`)
        return {
          index,
          id: `call-${task}-${name}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        }
      })
      const response = {
        id: `chatcmpl-${task}`,
        object: "chat.completion.chunk",
        created: 10,
        model: body.model,
        choices: [
          {
            index: 0,
            delta: { role: "assistant", tool_calls: calls },
            finish_reason: "tool_calls",
          },
        ],
      }
      return new Response(`data: ${JSON.stringify(response)}\n\ndata: [DONE]\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      })
    }
    const delta = (text: string, finish_reason: string | null) =>
      `data: ${JSON.stringify({ id: "chatcmpl-local", object: "chat.completion.chunk", created: 10, model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason }] })}\n\n`
    // Inspect what the provider received, without logging or returning the image data.
    if (
      last?.role === "user" &&
      Array.isArray(last.content) &&
      last.content.some((p) => p.text === "check-image")
    ) {
      const sizes = []
      for (const part of last.content) {
        if (part.type !== "image_url") continue
        const [mime, data] = String(part.image_url.url).split(";base64,")
        const meta = await new Bun.Image(Buffer.from(data, "base64")).metadata()
        sizes.push([meta.width, meta.height, meta.format, mime])
      }
      return new Response(delta("SIZES" + JSON.stringify(sizes), "stop") + "data: [DONE]\n\n", {
        headers: { "Content-Type": "text/event-stream" },
      })
    }
    const messages = JSON.stringify(body.messages)
    if (messages.includes("inspect-project-rules")) {
      const markers = new Set(Array.from(messages.matchAll(/OCM-RULE-([A-Z]+)/g), (m) => m[1]))
      return new Response(delta(`RULES[${[...markers].sort().join(",")}]`, "stop") + "data: [DONE]\n\n", {
        headers: { "Content-Type": "text/event-stream" },
      })
    }
    if (messages.includes("Return only the structured summary")) {
      return new Response(delta("## Objective\n- Local checkpoint complete.", "stop") + "data: [DONE]\n\n", {
        headers: { "Content-Type": "text/event-stream" },
      })
    }
    if (
      messages.includes("interrupt-fixture-repeat") ||
      (messages.includes("interrupt-fixture") &&
        !messages.includes("The server restarted while you were working"))
    ) {
      // The test terminates just this child once it receives the first token.
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(delta("Partial fixture output", null)))
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      )
    }
    return new Response(delta("Ответ ", null) + delta("получен", "stop") + "data: [DONE]\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    })
  },
  { preconnect: fetch.preconnect },
)
