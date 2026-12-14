const webpack = require("webpack");
const { CleanWebpackPlugin } = require("clean-webpack-plugin");
const HtmlWebpackPlugin = require("html-webpack-plugin");
const CopyWebpackPlugin = require("copy-webpack-plugin");
const path = require("path");

module.exports = {
  entry: {
    lottery: path.join(__dirname, "/src/lottery/index.js"),
    admin: path.join(__dirname, "/src/admin/index.js")
  },
  output: {
    path: path.join(__dirname, "/dist"),
    filename: "[name].js",
    clean: true
  },
  module: {
    rules: [
      {
        test: /(\.jsx|\.js)$/,
        use: {
          loader: "babel-loader",
          options: {
            presets: ['@babel/preset-env']
          }
        },
        exclude: /node_modules/
      },
      {
        test: /\.css$/,
        use: ["style-loader", "css-loader", "postcss-loader"]
      }
    ]
  },
  plugins: [
    new webpack.BannerPlugin("版权所有，翻版必究"),
    new HtmlWebpackPlugin({
      template: path.join(__dirname, "/src/index.html"),
      filename: "./index.html",
      chunks: ["lottery"]
    }),
    new HtmlWebpackPlugin({
      template: path.join(__dirname, "/src/admin.html"),
      filename: "./admin.html",
      chunks: ["admin"]
    }),
    new CopyWebpackPlugin({
      patterns: [
        { from: "src/lottery/voiceWorklet.js", to: "mc-voice-worklet.js" },
        { from: "src/lottery/voiceWorker.js", to: "mc-voice-worker.js" },
        { from: "src/img", to: "img", globOptions: { ignore: ["**/.DS_Store"] } },
        // Keep the WebP animation and the storyboard's cut frames in the
        // stage build. Source sheets and contact prints stay in the editor.
        { from: "src/worker", to: "worker", globOptions: { ignore: [
          "**/.DS_Store", "**/inspect-set-0[12].png", "**/key_frames_set_0[12].png", "**/worker_put.png"
        ] } },
        { from: "src/lottery/stage-design-prototype.html", to: "lottery/stage-design-prototype.html" },
        { from: "src/lottery/storyboard", to: "lottery/storyboard", globOptions: { ignore: ["**/.DS_Store"] } }
      ]
    })
  ]
};
