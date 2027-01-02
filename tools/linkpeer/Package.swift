// swift-tools-version:5.9
// 検査のための相手役（Mac の上で動く）。シミュレーターの中の本体のアプリと、本物の通信の部品どうしで送り・受け取りをする。
// 製品には入らない（tools/nearby-sim.sh が、クラウドの Mac の検査の中だけで組み立てて使う）。
import PackageDescription

let package = Package(
    name: "linkpeer",
    platforms: [.macOS(.v13)],
    dependencies: [.package(path: "../../ios/LinkKit")],
    targets: [
        .executableTarget(name: "linkpeer", dependencies: [.product(name: "LinkKit", package: "LinkKit")], path: "Sources/linkpeer"),
    ]
)
