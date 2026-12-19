// Install a Node-compatible DOMParser BEFORE importing the validators (which use
// the global DOMParser). Does not modify the site code.
import { DOMParser as XmlDomParser } from '@xmldom/xmldom';

class NodeDOMParser {
  parseFromString(source: string, mimeType: string) {
    // Browsers report well-formedness failures via a <parsererror> element that
    // parseXmlSafely reads with doc.querySelector('parsererror'). @xmldom/xmldom
    // reports them through onError / by throwing instead — collect the fatal
    // ones and mirror the browser contract, so a malformed XML yields the same
    // precise message under Node as in the browser (a stubbed `() => null`
    // would silently disable the detection).
    const fatal: string[] = [];
    let doc: unknown = null;
    try {
      doc = new XmlDomParser({
        onError: (level: string, message: string) => {
          if (level === 'fatalError') fatal.push(message);
        },
      }).parseFromString(source, mimeType as never);
    } catch (e) {
      fatal.push(e instanceof Error ? e.message : String(e));
    }
    if (!doc) doc = { documentElement: null };
    const d = doc as { querySelector?: unknown };
    if (typeof d.querySelector !== 'function') {
      (d as { querySelector: (sel: string) => unknown }).querySelector = (sel: string) =>
        sel === 'parsererror' && fatal.length
          ? { textContent: fatal.join('\n') }
          : null;
    }
    return doc;
  }
}

(globalThis as unknown as { DOMParser: unknown }).DOMParser = NodeDOMParser;

// STDOUT IS THE JSON-RPC CHANNEL of a stdio MCP server: every line on it must be an MCP
// message. Bundled libraries do not know that. SaxonJS, on a failed transformation, runs
// `console.log("Transformation failure: …")` before rethrowing — which is exactly what an
// EN 16931 file hitting issue #553 of the official artefacts triggers (two
// cac:PartyLegalEntity → XPTY0004). Until 11/12/2026 that line reached the client in the
// middle of the protocol stream. The MCP SDK writes its messages with process.stdout.write,
// not console.*, so sending console.log / info / debug to stderr changes nothing for the
// protocol. Proven on the built server by `npm run smoke` (the stdout purity check).
console.log = console.error;
console.info = console.error;
console.debug = console.error;
// `File` is global since Node 20 — nothing to polyfill.
