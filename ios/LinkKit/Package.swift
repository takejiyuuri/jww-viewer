// swift-tools-version:5.9
// 近くのミテハカールへ直接送るための通信の部品（1.7.0 段階 D）。本体のアプリからは独立していて、切り替え 1 つで外せる。
// Apple の端末では外の部品を 1 つも使わない。Linux で決まりの検査だけを流すときに限り、CryptoKit の代わりを入れる。
import PackageDescription

#if os(Linux)
let outside: [Package.Dependency] = [.package(url: "https://github.com/apple/swift-crypto.git", from: "3.0.0")]
let crypto: [Target.Dependency] = [.product(name: "Crypto", package: "swift-crypto")]
#else
let outside: [Package.Dependency] = []
let crypto: [Target.Dependency] = []
#endif

let package = Package(
    name: "LinkKit",
    platforms: [.iOS(.v15), .macOS(.v12)],
    products: [.library(name: "LinkKit", targets: ["LinkKit"])],
    dependencies: outside,
    targets: [
        .target(name: "LinkKit", dependencies: crypto, path: "Sources/LinkKit"),
        .testTarget(name: "LinkKitTests", dependencies: ["LinkKit"], path: "Tests/LinkKitTests"),
    ]
)
