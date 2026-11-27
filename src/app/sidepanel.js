import { platforms, filterPlatforms } from "../platforms/index.js";

const PLATFORM_ICONS = {
  "google-trends": `<svg viewBox="0 0 16 16" fill="none"><path d="M2 11.5L5.75 7.75L8.75 10.25L14 4.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M10.75 4.5H14V7.75" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  "sem": `<svg viewBox="0 0 16 16" fill="none"><circle cx="7" cy="7" r="4.25" stroke="currentColor" stroke-width="1.7"/><path d="M10.25 10.25L13.5 13.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path d="M5.5 7H8.5M7 5.5V8.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`,
  "sim": `<svg viewBox="0 0 16 16" fill="none"><path d="M8 2.25L9.5 6.5L13.75 8L9.5 9.5L8 13.75L6.5 9.5L2.25 8L6.5 6.5L8 2.25Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>`,
  "gamemonetize": `<svg viewBox="0 0 16 16" fill="none"><rect x="2" y="4.5" width="12" height="7.5" rx="3.25" stroke="currentColor" stroke-width="1.6"/><path d="M5.5 6.75V9.75M4 8.25H7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="10.75" cy="7.5" r="0.8" fill="currentColor"/><circle cx="11.75" cy="9.25" r="0.8" fill="currentColor"/></svg>`,
};

const ARROW_ICON = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M6.25 3.75L10.5 8L6.25 12.25" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function render() {
  const visible = filterPlatforms(platforms, document.getElementById("search").value);
  const container = document.getElementById("platforms");
  container.replaceChildren();
  document.getElementById("platform-count").textContent = `${visible.length} 个平台`;
  document.getElementById("no-results").hidden = visible.length > 0;
  for (const platform of visible) {
    const card = element("article", "tool-card");
    card.dataset.platform = platform.id;
    const heading = element("div", "tool-heading");
    const mark = element("span", "platform-mark");
    mark.setAttribute("aria-hidden", "true");
    if (PLATFORM_ICONS[platform.id]) mark.innerHTML = PLATFORM_ICONS[platform.id];
    else mark.textContent = platform.name.slice(0, 1);
    const details = element("div", "tool-details");
    details.append(element("h3", "", platform.name));
    if (platform.domain) details.append(element("p", "domain", platform.domain));
    heading.append(mark, details);
    card.append(heading);
    const list = element("div", "tool-list");
    for (const feature of platform.features) {
      const link = element("a", "open-tool");
      link.href = chrome.runtime.getURL(feature.page);
      link.setAttribute("aria-label", feature.name);
      link.title = feature.description;
      const content = element("span", "tool-content");
      content.append(element("strong", "", feature.name));
      const caps = element("span", "capabilities");
      if (feature.capabilities?.length) {
        for (const cap of feature.capabilities) caps.append(element("span", "capability-chip", cap));
      } else {
        caps.append(element("span", "capability-chip", feature.description));
      }
      content.append(caps);
      const arrow = element("span", "tool-arrow");
      arrow.setAttribute("aria-hidden", "true");
      arrow.innerHTML = ARROW_ICON;
      link.append(content, arrow);
      list.append(link);
    }
    card.append(list);
    if (platform.description) {
      const disclosure = element("details", "platform-description");
      disclosure.append(element("summary", "", "使用说明与隐私"));
      disclosure.append(element("p", "", platform.description));
      card.append(disclosure);
    }
    container.append(card);
  }
}

document.getElementById("version").textContent = `v${chrome.runtime.getManifest().version}`;
document.getElementById("search").addEventListener("input", render);
render();
