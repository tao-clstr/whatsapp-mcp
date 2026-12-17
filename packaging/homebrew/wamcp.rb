# TEMPLATE, NOT PUBLISHED.
# Complete this formula after the first npm publication:
#   1. Publish the package to npm.
#   2. Set `url` to the published tarball and replace the sha256 PLACEHOLDER with
#      the output of: curl -sL <url> | shasum -a 256
#   3. Copy this file into a tap repository (Formula/wamcp.rb) and run `brew audit --new --strict wamcp`
#      and `brew test wamcp`.
# The name "wamcp" is a working name and may change.
class Wamcp < Formula
  desc "MCP server for your personal WhatsApp, running on your own machine"
  homepage "https://github.com/tao-clstr/whatsapp-mcp"
  url "https://registry.npmjs.org/wamcp/-/wamcp-0.1.0.tgz"
  sha256 "PLACEHOLDER"
  license "MIT"

  depends_on "node"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink Dir["#{libexec}/bin/*"]
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/wamcp --version")
  end
end
