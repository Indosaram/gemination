import { writeSync } from "node:fs";
import { z } from "zod";

// Stands in for a browser whose first start is slow. It answers DevTools calls
// on the --remote-debugging-pipe descriptors (commands on 3, replies on 4)
// only after the delay in milliseconds given as its first argument, and exits
// once the driver closes the pipe.
const request = z.object({ id: z.number() });
await Bun.sleep(z.coerce.number().int().positive().parse(process.argv[2]));
const decoder = new TextDecoder();
let buffer = "";
for await (const chunk of Bun.file(3).stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  for (let end; (end = buffer.indexOf("\0")) !== -1;) {
    const { id } = request.parse(JSON.parse(buffer.slice(0, end)));
    buffer = buffer.slice(end + 1);
    writeSync(4, JSON.stringify({ id, result: {} }) + "\0");
  }
}
