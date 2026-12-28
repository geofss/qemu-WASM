const path = require("node:path");

const source = path.join(process.env.QEMU_WASM_SOURCE, "examples/networking/htdocs");
const output = process.env.QEMU_NETWORK_OUT;
if (!process.env.QEMU_WASM_SOURCE || !output) throw new Error("QEMU_WASM_SOURCE and QEMU_NETWORK_OUT are required.");

module.exports = {
  mode: "production",
  entry: {
    stack: path.join(source, "stack.js"),
    "stack-worker": path.join(source, "stack-worker.js")
  },
  output: {
    path: output,
    filename: "[name].js",
    library: { name: "Stack", type: "var" }
  },
  module: {
    rules: [{ test: /\.ts$/, exclude: /node_modules/, use: "ts-loader" }]
  },
  resolve: {
    alias: {
      "msw$": path.join(__dirname, "c2w-msw-shim.js"),
      "msw/browser$": path.join(__dirname, "c2w-msw-shim.js")
    },
    mainFields: ["browser", "module", "main"],
    extensions: [".ts", ".js"]
  }
};
