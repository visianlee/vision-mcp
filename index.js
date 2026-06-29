#!/usr/bin/env node
/**
 * Vision MCP Server — 多模型视觉桥接
 *
 * 结合社区最佳实践：
 * - mcp-vision: 多Provider支持、OCR、自动触发
 * - vision-bridge-mcp: 双模型桥接、本地缓存
 * - @haisto/vision-mcp: 专用工具(UI对比/错误诊断/图表分析)
 * - @three-ws/vision-mcp: 免费零配置
 * - mcp-multi-model: 智能路由
 * - mcp-plugin-vision: 多图片源(剪贴板/URL/本地)
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createHash } from "crypto";
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from "fs";
import { join, dirname } from "path";
import { homedir } from "os";
import { fileURLToPath } from "url";
import OpenAI from "openai";
import { GoogleGenerativeAI } from "@google/generative-ai";

// ============================================================
// 配置系统
// ============================================================

const __dirname = dirname(fileURLToPath(import.meta.url));

function loadConfig() {
  const configPath = join(__dirname, "config.json");
  const defaultConfig = {
    version: "1.0.0",
    // 默认视觉Provider
    defaultProvider: "auto",
    // 缓存配置
    cache: {
      enabled: true,
      dir: join(homedir(), ".vision-mcp-cache"),
      ttlDays: 7
    },
    // Provider配置
    providers: {
      // Gemini — 免费额度，推荐首选
      gemini: {
        enabled: true,
        model: "gemini-2.5-flash",
        apiKey: process.env.GEMINI_API_KEY || "",
        priority: 1,
        free: true
      },
      // 硅基流动 — 国内顺畅，送额度
      siliconflow: {
        enabled: true,
        model: "deepseek-ai/deepseek-vl2",
        apiKey: process.env.SILICONFLOW_API_KEY || "",
        baseURL: "https://api.siliconflow.cn/v1",
        priority: 2,
        free: true
      },
      // OpenAI — 质量最高
      openai: {
        enabled: false,
        model: "gpt-4o",
        apiKey: process.env.OPENAI_API_KEY || "",
        baseURL: "https://api.openai.com/v1",
        priority: 3,
        free: false
      },
      // 阿里百炼 — 国内，Qwen-VL
      dashscope: {
        enabled: false,
        model: "qwen-vl-max",
        apiKey: process.env.DASHSCOPE_API_KEY || "",
        baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        priority: 4,
        free: false
      },
      // 任意 OpenAI 兼容API
      custom: {
        enabled: false,
        model: process.env.CUSTOM_VISION_MODEL || "",
        apiKey: process.env.CUSTOM_VISION_KEY || "",
        baseURL: process.env.CUSTOM_VISION_BASE_URL || "",
        priority: 5,
        free: false
      }
    },
    // 工具行为
    tools: {
      analyze_image: { enabled: true, maxSizeMB: 20 },
      compare_images: { enabled: true, maxSizeMB: 20 },
      ocr_text: { enabled: true, maxSizeMB: 20 },
      diagnose_error: { enabled: true, maxSizeMB: 15 },
      analyze_diagram: { enabled: true, maxSizeMB: 15 },
      analyze_ui: { enabled: true, maxSizeMB: 15 },
      check_vision: { enabled: true }
    }
  };

  try {
    const userConfig = JSON.parse(readFileSync(configPath, "utf-8"));
    return deepMerge(defaultConfig, userConfig);
  } catch {
    return defaultConfig;
  }
}

function deepMerge(target, source) {
  const output = { ...target };
  for (const key of Object.keys(source)) {
    if (source[key] && typeof source[key] === "object" && !Array.isArray(source[key])) {
      output[key] = deepMerge(target[key] || {}, source[key]);
    } else {
      output[key] = source[key];
    }
  }
  return output;
}

const CONFIG = loadConfig();

// ============================================================
// 缓存系统 (参考 vision-bridge-mcp)
// ============================================================

function getCacheDir() {
  const dir = CONFIG.cache.dir;
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

function getCachePath(key) {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return join(getCacheDir(), `${hash}.md`);
}

function cleanExpiredCache() {
  const dir = getCacheDir();
  const ttl = CONFIG.cache.ttlDays * 86400000;
  const now = Date.now();
  try {
    const files = readFileSync ? require("fs").readdirSync(dir) : [];
    // 简化：每次调用时1%概率清理
    if (Math.random() > 0.01) return;
    for (const file of files) {
      const fp = join(dir, file);
      if (now - statSync(fp).mtimeMs > ttl) {
        try { require("fs").unlinkSync(fp); } catch {}
      }
    }
  } catch {}
}

function cacheGet(key) {
  if (!CONFIG.cache.enabled) return null;
  cleanExpiredCache();
  const fp = getCachePath(key);
  if (existsSync(fp)) {
    const age = Date.now() - statSync(fp).mtimeMs;
    if (age < CONFIG.cache.ttlDays * 86400000) {
      return readFileSync(fp, "utf-8");
    }
  }
  return null;
}

function cacheSet(key, value) {
  if (!CONFIG.cache.enabled) return;
  const fp = getCachePath(key);
  try { writeFileSync(fp, value, "utf-8"); } catch {}
}

// ============================================================
// 图片加载
// ============================================================

function loadImage(source) {
  // 本地文件
  if (!source.startsWith("http://") && !source.startsWith("https://") && !source.startsWith("data:")) {
    const path = source.replace(/^file:\/\//, "");
    if (!existsSync(path)) throw new Error(`文件不存在: ${path}`);
    const sizeMB = statSync(path).size / 1024 / 1024;
    if (sizeMB > 20) throw new Error(`文件过大 (${sizeMB.toFixed(1)}MB > 20MB)`);
    const mime = guessMime(path);
    return {
      data: readFileSync(path).toString("base64"),
      mimeType: mime,
      sourceType: "file",
      originalPath: path
    };
  }
  // Data URL
  if (source.startsWith("data:")) {
    const match = source.match(/^data:([^;]+);base64,(.+)$/);
    if (!match) throw new Error("无效的 Data URL");
    return {
      data: match[2],
      mimeType: match[1],
      sourceType: "data_url"
    };
  }
  // HTTP URL (需要额外处理，这里先抛错提示)
  throw new Error("HTTP URL 暂不支持，请先下载到本地后使用本地路径");
}

function guessMime(path) {
  const ext = path.split(".").pop().toLowerCase();
  const map = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
    webp: "image/webp", gif: "image/gif", bmp: "image/bmp",
    svg: "image/svg+xml", tiff: "image/tiff", heic: "image/heic"
  };
  return map[ext] || "image/png";
}

// ============================================================
// Provider 客户端工厂
// ============================================================

function getEnabledProviders() {
  const entries = Object.entries(CONFIG.providers)
    .filter(([_, p]) => p.enabled && p.apiKey)
    .sort((a, b) => a[1].priority - b[1].priority);
  return entries;
}

async function callVisionAPI(imageData, prompt, providerName = null) {
  // 如果指定了Provider
  if (providerName && CONFIG.providers[providerName]) {
    const p = CONFIG.providers[providerName];
    if (!p.apiKey) throw new Error(`Provider ${providerName} 未配置 API Key`);
    return await callProvider(p, imageData, prompt);
  }

  // 自动选择(按优先级)
  const providers = getEnabledProviders();
  if (providers.length === 0) {
    throw new Error(
      "没有可用的视觉Provider！请至少配置一个API Key:\n" +
      "  - GEMINI_API_KEY (免费): https://aistudio.google.com/apikey\n" +
      "  - SILICONFLOW_API_KEY (免费): https://siliconflow.cn\n" +
      "  - OPENAI_API_KEY (付费): https://platform.openai.com"
    );
  }

  let lastError = null;
  for (const [name, provider] of providers) {
    try {
      return await callProvider(provider, imageData, prompt);
    } catch (e) {
      lastError = e;
      // 非认证错误才继续fallback
      if (e.message?.includes("401") || e.message?.includes("403")) continue;
      if (providers.length > 1) continue;
      throw e;
    }
  }
  throw lastError || new Error("所有Provider调用失败");
}

async function callProvider(provider, imageData, prompt) {
  // Google Gemini
  if (provider.apiKey && provider.model?.includes("gemini")) {
    const genAI = new GoogleGenerativeAI(provider.apiKey);
    const model = genAI.getGenerativeModel({ model: provider.model });
    const result = await model.generateContent([
      prompt,
      { inlineData: { mimeType: imageData.mimeType, data: imageData.data } }
    ]);
    return result.response.text();
  }

  // OpenAI 兼容 API (硅基流动、阿里百炼、原生OpenAI等)
  const client = new OpenAI({
    apiKey: provider.apiKey,
    baseURL: provider.baseURL || "https://api.openai.com/v1"
  });

  const response = await client.chat.completions.create({
    model: provider.model,
    messages: [{
      role: "user",
      content: [
        { type: "text", text: prompt },
        { type: "image_url", image_url: { url: `data:${imageData.mimeType};base64,${imageData.data}` } }
      ]
    }],
    max_tokens: 4096
  });

  return response.choices[0].message.content;
}

// ============================================================
// 提示词模板 (参考 @haisto/vision-mcp 的专用工具思路)
// ============================================================

const PROMPTS = {
  analyze: (question) => question || `请详细描述这张图片的内容。包含：
1. 整体概述
2. 关键元素和细节
3. 文字内容（如有）
4. 布局/结构分析
请用中文回答。`,

  ocr: (lang) => `请精确提取图片中的所有文字。${lang ? `目标语言: ${lang}` : ""}
要求：
- 保持原文排版结构
- 表格内容以Markdown表格输出
- 手写文字也要尽力识别
- 不要添加任何额外解释`,

  compare: `请逐一对比这两张图片的差异：
1. 列出所有不同的地方
2. 对每个差异标注严重程度（严重/一般/细微）
3. 判断是否存在功能性问题或样式回归
请用表格形式输出。`,

  diagnose: `这是一张错误截图。请分析：
1. 错误类型和具体信息
2. 可能的根本原因
3. 建议的修复步骤（按优先级排序）
4. 如果是代码错误，给出修复示例
请用中文回答。`,

  diagram: `请分析这张技术图表：
1. 图表类型
2. 核心架构/流程描述
3. 关键组件和它们之间的关系
4. 潜在问题或改进建议
请用中文回答。`,

  ui: `请分析这张UI截图：
1. 页面类型和功能
2. 布局结构
3. 设计优缺点
4. 可访问性和用户体验问题
5. 改进建议
请用中文回答。`
};

// ============================================================
// 核心工具实现
// ============================================================

async function doAnalyzeImage({ image_path, question }, provider) {
  const img = loadImage(image_path);
  const cacheKey = `analyze:${image_path}:${question || ""}:${provider || "auto"}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  const result = await callVisionAPI(img, PROMPTS.analyze(question), provider);
  cacheSet(cacheKey, result);
  return result;
}

async function doCompareImages({ image_1, image_2, question }, provider) {
  const img1 = loadImage(image_1);
  const img2 = loadImage(image_2);
  const cacheKey = `compare:${image_1}:${image_2}:${question || ""}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  const prompt = question || PROMPTS.compare;
  // Gemini 支持多图，OpenAI兼容的需要特殊处理
  if (provider === "gemini" || CONFIG.providers.gemini?.enabled) {
    try {
      const genAI = new GoogleGenerativeAI(CONFIG.providers.gemini.apiKey);
      const model = genAI.getGenerativeModel({ model: CONFIG.providers.gemini.model });
      const result = await model.generateContent([
        prompt,
        { inlineData: { mimeType: img1.mimeType, data: img1.data } },
        { inlineData: { mimeType: img2.mimeType, data: img2.data } }
      ]);
      const text = result.response.text();
      cacheSet(cacheKey, text);
      return text;
    } catch {}
  }

  // Fallback: 分别描述再对比
  const desc1 = await callVisionAPI(img1, "请详细描述这张图片", provider);
  const desc2 = await callVisionAPI(img2, "请详细描述这张图片", provider);
  const result = `## 图片对比分析\n\n### 图片1描述\n${desc1}\n\n### 图片2描述\n${desc2}\n\n> 💡 请主模型基于以上描述进行对比分析`;
  cacheSet(cacheKey, result);
  return result;
}

async function doOCR({ image_path, language }, provider) {
  const img = loadImage(image_path);
  const cacheKey = `ocr:${image_path}:${language || ""}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  const result = await callVisionAPI(img, PROMPTS.ocr(language), provider);
  cacheSet(cacheKey, result);
  return result;
}

async function doDiagnoseError({ image_path, context }, provider) {
  const img = loadImage(image_path);
  let prompt = PROMPTS.diagnose;
  if (context) prompt = `附加上下文: ${context}\n\n${prompt}`;

  const result = await callVisionAPI(img, prompt, provider);
  return result;
}

async function doAnalyzeDiagram({ image_path, diagram_type }, provider) {
  const img = loadImage(image_path);
  let prompt = PROMPTS.diagram;
  if (diagram_type) prompt = `图表类型: ${diagram_type}\n\n${prompt}`;

  const result = await callVisionAPI(img, prompt, provider);
  return result;
}

async function doAnalyzeUI({ image_path, aspect }, provider) {
  const img = loadImage(image_path);
  let prompt = PROMPTS.ui;
  if (aspect) prompt = `重点关注: ${aspect}\n\n${prompt}`;

  const result = await callVisionAPI(img, prompt, provider);
  return result;
}

// ============================================================
// MCP Server 定义
// ============================================================

const TOOLS = [
  {
    name: "analyze_image",
    description: "分析图片内容 — 截图、设计稿、照片等。让纯文本模型也能'看见'图片。",
    inputSchema: {
      type: "object",
      properties: {
        image_path: { type: "string", description: "图片路径(本地绝对路径，如 C:\\screenshot.png 或 /home/user/photo.jpg)" },
        question: { type: "string", description: "要询问的具体问题。留空则返回完整描述。" },
        provider: { type: "string", description: "指定视觉Provider(可选): gemini, siliconflow, openai, dashscope, custom。留空自动选择。" }
      },
      required: ["image_path"]
    }
  },
  {
    name: "compare_images",
    description: "对比两张图片的差异 — 适用于UI回归测试、设计稿vs实现对比。",
    inputSchema: {
      type: "object",
      properties: {
        image_1: { type: "string", description: "第一张图片路径" },
        image_2: { type: "string", description: "第二张图片路径" },
        question: { type: "string", description: "自定义对比问题(可选)" },
        provider: { type: "string", description: "指定视觉Provider(可选)" }
      },
      required: ["image_1", "image_2"]
    }
  },
  {
    name: "ocr_text",
    description: "从图片中提取文字(OCR) — 适用于扫描件、表格截图、手写笔记等。",
    inputSchema: {
      type: "object",
      properties: {
        image_path: { type: "string", description: "图片路径" },
        language: { type: "string", description: "目标语言(可选): zh, en, ja, ko等" },
        provider: { type: "string", description: "指定视觉Provider(可选)" }
      },
      required: ["image_path"]
    }
  },
  {
    name: "diagnose_error",
    description: "诊断错误截图 — 分析报错信息、堆栈跟踪，给出修复建议。",
    inputSchema: {
      type: "object",
      properties: {
        image_path: { type: "string", description: "错误截图路径" },
        context: { type: "string", description: "附加上下文(如使用的技术栈、操作步骤)" },
        provider: { type: "string", description: "指定视觉Provider(可选)" }
      },
      required: ["image_path"]
    }
  },
  {
    name: "analyze_diagram",
    description: "分析技术图表 — 架构图、流程图、UML、ER图等。",
    inputSchema: {
      type: "object",
      properties: {
        image_path: { type: "string", description: "图表图片路径" },
        diagram_type: { type: "string", description: "图表类型(可选): architecture, flowchart, uml, er, sequence等" },
        provider: { type: "string", description: "指定视觉Provider(可选)" }
      },
      required: ["image_path"]
    }
  },
  {
    name: "analyze_ui",
    description: "分析UI截图 — 评估设计、布局、可用性、可访问性。",
    inputSchema: {
      type: "object",
      properties: {
        image_path: { type: "string", description: "UI截图路径" },
        aspect: { type: "string", description: "关注方向(可选): layout, color, typography, accessibility, ux" },
        provider: { type: "string", description: "指定视觉Provider(可选)" }
      },
      required: ["image_path"]
    }
  },
  {
    name: "check_vision",
    description: "检查视觉服务状态 — 查看哪些Provider可用、当前配置。",
    inputSchema: {
      type: "object",
      properties: {}
    }
  }
];

// ============================================================
// 启动
// ============================================================

const server = new Server(
  { name: "vision-mcp", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.filter(t => {
    const key = t.name;
    return CONFIG.tools[key]?.enabled !== false;
  })
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const startTime = Date.now();

  try {
    let result;

    switch (name) {
      case "analyze_image":
        result = await doAnalyzeImage(args, args?.provider);
        break;
      case "compare_images":
        result = await doCompareImages(args, args?.provider);
        break;
      case "ocr_text":
        result = await doOCR(args, args?.provider);
        break;
      case "diagnose_error":
        result = await doDiagnoseError(args, args?.provider);
        break;
      case "analyze_diagram":
        result = await doAnalyzeDiagram(args, args?.provider);
        break;
      case "analyze_ui":
        result = await doAnalyzeUI(args, args?.provider);
        break;
      case "check_vision": {
        const providers = getEnabledProviders();
        result = `## 🔍 Vision MCP 状态\n\n` +
          `**配置版本**: ${CONFIG.version}\n` +
          `**缓存状态**: ${CONFIG.cache.enabled ? `✅ 启用 (${CONFIG.cache.dir}, TTL=${CONFIG.cache.ttlDays}天)` : "❌ 禁用"}\n\n` +
          `### 可用Providers (按优先级)\n` +
          (providers.length > 0
            ? providers.map(([name, p], i) =>
                `${i + 1}. **${name}** → ${p.model} ${p.free ? "🆓免费" : "💰付费"} [优先级:${p.priority}]`
              ).join("\n")
            : "⚠️ 没有配置任何Provider！请设置环境变量:\n" +
              "  - GEMINI_API_KEY (免费推荐)\n" +
              "  - SILICONFLOW_API_KEY (国内免费)") +
          `\n\n### 可用工具\n` +
          TOOLS.filter(t => CONFIG.tools[t.name]?.enabled !== false)
            .map(t => `- **${t.name}**: ${t.description.slice(0, 60)}...`)
            .join("\n");
        break;
      }
      default:
        throw new Error(`未知工具: ${name}`);
    }

    const elapsed = Date.now() - startTime;
    const footer = `\n\n---\n*⏱ ${(elapsed / 1000).toFixed(1)}s | 📦 vision-mcp v${CONFIG.version}*`;

    return {
      content: [{ type: "text", text: result + footer }],
      isError: false
    };
  } catch (error) {
    return {
      content: [{
        type: "text",
        text: `## ❌ 视觉分析失败\n\n**错误**: ${error.message}\n\n` +
          `**排查建议**:\n` +
          `1. 检查图片路径是否正确\n` +
          `2. 确认至少有一个Provider的API Key已配置\n` +
          `3. 使用 check_vision 工具查看状态\n` +
          `4. 查看配置: ${join(__dirname, "config.json")}`
      }],
      isError: true
    };
  }
});

// 启动
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // 仅在非 stdio 绑定时输出（调试用，正式运行不输出以免污染 stdio）
  if (process.env.VISION_DEBUG) {
    console.error(`[vision-mcp] 已启动 v${CONFIG.version}`);
    console.error(`[vision-mcp] 可用Providers: ${getEnabledProviders().map(([n]) => n).join(", ") || "无"}`);
  }
}

main().catch(console.error);
