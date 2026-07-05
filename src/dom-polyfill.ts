// Install a Node-compatible DOMParser BEFORE importing the validators (which use
// the global DOMParser). Does not modify the site code.
import { DOMParser as XmlDomParser } from '@xmldom/xmldom';

class NodeDOMParser {
  parseFromString(source: string, mimeType: string) {
    const doc = new XmlDomParser().parseFromString(source, mimeType as never);
    // Browsers report parse errors via a <parsererror> element; @xmldom/xmldom does
    // not, so we stub the call out to avoid a crash.
    if (typeof (doc as { querySelector?: unknown }).querySelector !== 'function') {
      (doc as unknown as { querySelector: () => null }).querySelector = () => null;
    }
    return doc;
  }
}

(globalThis as unknown as { DOMParser: unknown }).DOMParser = NodeDOMParser;
// `File` is global since Node 20 — nothing to polyfill.
