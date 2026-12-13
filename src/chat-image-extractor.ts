import { discoverConnectedAsideProfile, extractViaAside, findAsideBinary } from "./chat-image-aside.ts";
import { extractViaCdp } from "./chat-image-cdp.ts";
import { isTrustedGeminiImageUrl, type ChatImageExtractor } from "./chat-image-validation.ts";

export const defaultChatImageExtractor: ChatImageExtractor = async (options) => {
  if (options.source === "aside") return await extractViaAside(options);
  if (options.source === "cdp") return await extractViaCdp(options);
  const asideBin = findAsideBinary();
  if (asideBin && (options.profile || process.env.GEMINATION_ASIDE_PROFILE || discoverConnectedAsideProfile(asideBin))) {
    return await extractViaAside(options);
  }
  if (options.cdpUrl || process.env.GEMINATION_CDP_URL) {
    return await extractViaCdp(options);
  }
  throw new Error(
    "No authenticated local browser transport available. Open Aside with a connected profile, or pass source='cdp' with a loopback cdp_url.",
  );
};

export { isTrustedGeminiImageUrl };
