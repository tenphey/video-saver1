const statusElement = document.querySelector("#status");
const refreshButton = document.querySelector("#refresh");
const emptyElement = document.querySelector("#empty");
const listElement = document.querySelector("#image-list");
const templateElement = document.querySelector("#image-item-template");

let currentImages = [];

document.addEventListener("DOMContentLoaded", scanCurrentTab);
refreshButton.addEventListener("click", scanCurrentTab);
listElement.addEventListener("click", handleImageAction);

async function scanCurrentTab() {
  setLoadingState(true, "正在扫描当前标签页…");
  listElement.replaceChildren();
  emptyElement.hidden = true;
  currentImages = [];

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) {
      throw new Error("没有找到当前标签页。");
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: collectImagesFromPage
    });

    currentImages = mergeFrameResults(results);
    renderImages(currentImages);
    setLoadingState(false, `发现 ${currentImages.length} 张图片`);
  } catch (error) {
    setLoadingState(false, "扫描失败");
    showEmpty(error.message || "这个页面不允许扩展读取内容。");
  }
}

function collectImagesFromPage() {
  const imageMap = new Map();

  function addImage(rawUrl, source, meta = {}) {
    if (!rawUrl || typeof rawUrl !== "string") {
      return;
    }

    const cleanedUrl = rawUrl.trim();
    if (!cleanedUrl || cleanedUrl.startsWith("chrome-extension:")) {
      return;
    }

    let url;
    try {
      url = new URL(cleanedUrl, document.baseURI).href;
    } catch {
      return;
    }

    if (!/^(https?:|data:image\/|blob:)/i.test(url)) {
      return;
    }

    const existing = imageMap.get(url);
    if (existing) {
      existing.sources.add(source);
      existing.width = Math.max(existing.width || 0, meta.width || 0);
      existing.height = Math.max(existing.height || 0, meta.height || 0);
      return;
    }

    imageMap.set(url, {
      url,
      source,
      sources: new Set([source]),
      alt: meta.alt || "",
      width: meta.width || 0,
      height: meta.height || 0,
      frameUrl: location.href
    });
  }

  function addSrcset(srcset, source, meta = {}) {
    if (!srcset) {
      return;
    }

    for (const part of srcset.split(",")) {
      const src = part.trim().split(/\s+/)[0];
      addImage(src, source, meta);
    }
  }

  function addCssUrls(value, source) {
    if (!value || value === "none") {
      return;
    }

    const matches = value.matchAll(/url\((["']?)(.*?)\1\)/g);
    for (const match of matches) {
      addImage(match[2], source);
    }
  }

  for (const image of document.images) {
    addImage(image.currentSrc, "img.currentSrc", {
      alt: image.alt,
      width: image.naturalWidth,
      height: image.naturalHeight
    });
    addImage(image.src, "img.src", {
      alt: image.alt,
      width: image.naturalWidth,
      height: image.naturalHeight
    });
    addSrcset(image.srcset, "img.srcset", {
      alt: image.alt,
      width: image.naturalWidth,
      height: image.naturalHeight
    });
  }

  for (const source of document.querySelectorAll("picture source[srcset], source[srcset]")) {
    addSrcset(source.getAttribute("srcset"), "source.srcset");
  }

  for (const link of document.querySelectorAll('link[rel~="icon"], link[rel="apple-touch-icon"], link[rel="preload"][as="image"]')) {
    addImage(link.getAttribute("href"), "link.href");
  }

  for (const meta of document.querySelectorAll('meta[property="og:image"], meta[name="twitter:image"]')) {
    addImage(meta.getAttribute("content"), "meta.content");
  }

  const elements = Array.from(document.querySelectorAll("*")).slice(0, 3000);
  for (const element of elements) {
    const style = getComputedStyle(element);
    addCssUrls(style.backgroundImage, "css.backgroundImage");
    addCssUrls(style.borderImageSource, "css.borderImageSource");
    addCssUrls(style.listStyleImage, "css.listStyleImage");
    addImage(element.getAttribute("data-src"), "data-src");
    addImage(element.getAttribute("data-original"), "data-original");
    addSrcset(element.getAttribute("data-srcset"), "data-srcset");
  }

  for (const entry of performance.getEntriesByType("resource")) {
    if (isLikelyImageResource(entry)) {
      addImage(entry.name, `performance.${entry.initiatorType || "resource"}`);
    }
  }

  return {
    frameUrl: location.href,
    frameTitle: document.title,
    images: Array.from(imageMap.values()).map((image) => ({
      ...image,
      sources: Array.from(image.sources)
    }))
  };

  function isLikelyImageResource(entry) {
    if (["img", "image", "picture", "input", "css"].includes(entry.initiatorType)) {
      return true;
    }

    return /\.(avif|bmp|gif|ico|jpe?g|png|svg|webp)([?#].*)?$/i.test(entry.name);
  }
}

function mergeFrameResults(results) {
  const merged = new Map();

  for (const result of results || []) {
    for (const image of result.result?.images || []) {
      const existing = merged.get(image.url);
      if (!existing) {
        merged.set(image.url, image);
        continue;
      }

      existing.sources = Array.from(new Set([...existing.sources, ...image.sources]));
      existing.width = Math.max(existing.width || 0, image.width || 0);
      existing.height = Math.max(existing.height || 0, image.height || 0);
    }
  }

  return Array.from(merged.values());
}

function renderImages(images) {
  listElement.replaceChildren();

  if (images.length === 0) {
    showEmpty("当前页面没有可展示的图片资源。");
    return;
  }

  const fragment = document.createDocumentFragment();
  images.forEach((image, index) => {
    const item = templateElement.content.firstElementChild.cloneNode(true);
    const thumb = item.querySelector(".thumb");
    const title = item.querySelector(".title");
    const details = item.querySelector(".details");
    const url = item.querySelector(".url");

    item.dataset.index = String(index);
    thumb.src = image.url;
    thumb.alt = image.alt || "图片预览";
    thumb.addEventListener("error", () => {
      thumb.removeAttribute("src");
      thumb.alt = "无法预览";
    }, { once: true });

    title.textContent = getDisplayName(image.url, index);
    details.textContent = getDetails(image);
    url.textContent = image.url;
    url.title = image.url;

    fragment.append(item);
  });

  listElement.append(fragment);
}

async function handleImageAction(event) {
  const button = event.target.closest("button");
  const item = event.target.closest(".image-item");
  if (!button || !item) {
    return;
  }

  const image = currentImages[Number(item.dataset.index)];
  if (!image) {
    return;
  }

  if (button.classList.contains("open")) {
    await chrome.tabs.create({ url: image.url });
    return;
  }

  if (button.classList.contains("download")) {
    button.disabled = true;
    button.textContent = "下载中";
    try {
      await chrome.downloads.download({
        url: image.url,
        filename: `video-saver-images/${createFileName(image.url)}`,
        saveAs: false
      });
      button.textContent = "已开始";
    } catch (error) {
      button.disabled = false;
      button.textContent = "下载";
      setLoadingState(false, `下载失败：${error.message || "未知错误"}`);
    }
  }
}

function getDisplayName(url, index) {
  try {
    const parsedUrl = new URL(url);
    const name = decodeURIComponent(parsedUrl.pathname.split("/").filter(Boolean).pop() || "");
    return name || `图片 ${index + 1}`;
  } catch {
    return `图片 ${index + 1}`;
  }
}

function getDetails(image) {
  const size = image.width && image.height ? `${image.width}×${image.height}` : "尺寸未知";
  const source = image.sources?.slice(0, 2).join(", ") || image.source || "来源未知";
  return `${size} · ${source}`;
}

function createFileName(url) {
  const fallback = `image-${Date.now()}.png`;

  if (url.startsWith("data:image/")) {
    const extension = url.match(/^data:image\/([a-z0-9.+-]+)/i)?.[1]?.replace("jpeg", "jpg") || "png";
    return `image-${Date.now()}.${extension}`;
  }

  try {
    const parsedUrl = new URL(url);
    const rawName = decodeURIComponent(parsedUrl.pathname.split("/").filter(Boolean).pop() || fallback);
    const safeName = rawName.replace(/[\\/:*?"<>|]+/g, "_").slice(0, 180);
    return /\.[a-z0-9]{2,5}$/i.test(safeName) ? safeName : `${safeName}.jpg`;
  } catch {
    return fallback;
  }
}

function setLoadingState(isLoading, message) {
  refreshButton.disabled = isLoading;
  statusElement.textContent = message;
}

function showEmpty(message) {
  emptyElement.hidden = false;
  emptyElement.querySelector("span").textContent = message;
}
