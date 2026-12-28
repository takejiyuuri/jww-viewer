#!/usr/bin/env python3
"""確認用アプリの Xcode の設計図（LinkTest.xcodeproj）を作る。

ソースを足したり消したりしたら、linktest/ の中でこれを流し直してコミットする：
    python3 tools/make-xcodeproj.py
アプリは部品（Sources/LinkKit）のソースをそのまま取り込む。外の部品は 1 つも使わない。
"""
import hashlib
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NAME = "LinkTest"
BUNDLE = "io.github.takejiyuuri.mitehakaru.linktest"


def uid(*parts):
    return hashlib.md5("/".join(parts).encode()).hexdigest()[:24].upper()


def swift_files(folder):
    d = os.path.join(ROOT, folder)
    return sorted(f for f in os.listdir(d) if f.endswith(".swift"))


groups = [("Sources/LinkKit", swift_files("Sources/LinkKit")), ("App", swift_files("App"))]
sources = [(g, f) for g, fs in groups for f in fs]
o = []
w = o.append
w("// !$*UTF8*$!\n{\n\tarchiveVersion = 1;\n\tclasses = {\n\t};\n\tobjectVersion = 56;\n\tobjects = {\n")

w("/* Begin PBXBuildFile section */")
for g, f in sources:
    w(f"\t\t{uid('build', g, f)} /* {f} in Sources */ = {{isa = PBXBuildFile; fileRef = {uid('file', g, f)} /* {f} */; }};")
w(f"\t\t{uid('build', 'assets')} /* Assets.xcassets in Resources */ = {{isa = PBXBuildFile; fileRef = {uid('file', 'assets')} /* Assets.xcassets */; }};")
w(f"\t\t{uid('build', 'privacy')} /* PrivacyInfo.xcprivacy in Resources */ = {{isa = PBXBuildFile; fileRef = {uid('file', 'privacy')} /* PrivacyInfo.xcprivacy */; }};")
w("/* End PBXBuildFile section */\n")

w("/* Begin PBXFileReference section */")
for g, f in sources:
    w(f"\t\t{uid('file', g, f)} /* {f} */ = {{isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = {f}; sourceTree = \"<group>\"; }};")
w(f"\t\t{uid('file', 'assets')} /* Assets.xcassets */ = {{isa = PBXFileReference; lastKnownFileType = folder.assetcatalog; path = Assets.xcassets; sourceTree = \"<group>\"; }};")
w(f"\t\t{uid('file', 'privacy')} /* PrivacyInfo.xcprivacy */ = {{isa = PBXFileReference; lastKnownFileType = text.xml; path = PrivacyInfo.xcprivacy; sourceTree = \"<group>\"; }};")
w(f"\t\t{uid('file', 'plist')} /* Info.plist */ = {{isa = PBXFileReference; lastKnownFileType = text.plist.xml; path = Info.plist; sourceTree = \"<group>\"; }};")
w(f"\t\t{uid('product')} /* {NAME}.app */ = {{isa = PBXFileReference; explicitFileType = wrapper.application; includeInIndex = 0; path = {NAME}.app; sourceTree = BUILT_PRODUCTS_DIR; }};")
w("/* End PBXFileReference section */\n")

w("/* Begin PBXFrameworksBuildPhase section */")
w(f"\t\t{uid('phase', 'frameworks')} /* Frameworks */ = {{\n\t\t\tisa = PBXFrameworksBuildPhase;\n\t\t\tbuildActionMask = 2147483647;\n\t\t\tfiles = (\n\t\t\t);\n\t\t\trunOnlyForDeploymentPostprocessing = 0;\n\t\t}};")
w("/* End PBXFrameworksBuildPhase section */\n")

w("/* Begin PBXGroup section */")
w(f"\t\t{uid('group', 'root')} = {{\n\t\t\tisa = PBXGroup;\n\t\t\tchildren = (\n\t\t\t\t{uid('group', 'App')} /* App */,\n\t\t\t\t{uid('group', 'Sources/LinkKit')} /* LinkKit */,\n\t\t\t\t{uid('group', 'products')} /* Products */,\n\t\t\t);\n\t\t\tsourceTree = \"<group>\";\n\t\t}};")
w(f"\t\t{uid('group', 'products')} /* Products */ = {{\n\t\t\tisa = PBXGroup;\n\t\t\tchildren = (\n\t\t\t\t{uid('product')} /* {NAME}.app */,\n\t\t\t);\n\t\t\tname = Products;\n\t\t\tsourceTree = \"<group>\";\n\t\t}};")
for g, fs in groups:
    kids = "".join(f"\t\t\t\t{uid('file', g, f)} /* {f} */,\n" for f in fs)
    if g == "App":
        kids += f"\t\t\t\t{uid('file', 'assets')} /* Assets.xcassets */,\n\t\t\t\t{uid('file', 'plist')} /* Info.plist */,\n\t\t\t\t{uid('file', 'privacy')} /* PrivacyInfo.xcprivacy */,\n"
    label = os.path.basename(g)
    extra = f"\t\t\tname = {label};\n" if label != g else ""
    w(f"\t\t{uid('group', g)} /* {label} */ = {{\n\t\t\tisa = PBXGroup;\n\t\t\tchildren = (\n{kids}\t\t\t);\n{extra}\t\t\tpath = \"{g}\";\n\t\t\tsourceTree = \"<group>\";\n\t\t}};")
w("/* End PBXGroup section */\n")

w("/* Begin PBXNativeTarget section */")
w(f"""\t\t{uid('target')} /* {NAME} */ = {{
\t\t\tisa = PBXNativeTarget;
\t\t\tbuildConfigurationList = {uid('configs', 'target')} /* Build configuration list for PBXNativeTarget "{NAME}" */;
\t\t\tbuildPhases = (
\t\t\t\t{uid('phase', 'sources')} /* Sources */,
\t\t\t\t{uid('phase', 'frameworks')} /* Frameworks */,
\t\t\t\t{uid('phase', 'resources')} /* Resources */,
\t\t\t);
\t\t\tbuildRules = (
\t\t\t);
\t\t\tdependencies = (
\t\t\t);
\t\t\tname = {NAME};
\t\t\tproductName = {NAME};
\t\t\tproductReference = {uid('product')} /* {NAME}.app */;
\t\t\tproductType = "com.apple.product-type.application";
\t\t}};""")
w("/* End PBXNativeTarget section */\n")

w("/* Begin PBXProject section */")
w(f"""\t\t{uid('project')} /* Project object */ = {{
\t\t\tisa = PBXProject;
\t\t\tattributes = {{
\t\t\t\tBuildIndependentTargetsInParallel = 1;
\t\t\t\tLastSwiftUpdateCheck = 1500;
\t\t\t\tLastUpgradeCheck = 1500;
\t\t\t\tTargetAttributes = {{
\t\t\t\t\t{uid('target')} = {{
\t\t\t\t\t\tCreatedOnToolsVersion = 15.0;
\t\t\t\t\t}};
\t\t\t\t}};
\t\t\t}};
\t\t\tbuildConfigurationList = {uid('configs', 'project')} /* Build configuration list for PBXProject "{NAME}" */;
\t\t\tcompatibilityVersion = "Xcode 14.0";
\t\t\tdevelopmentRegion = ja;
\t\t\thasScannedForEncodings = 0;
\t\t\tknownRegions = (
\t\t\t\tja,
\t\t\t\tBase,
\t\t\t);
\t\t\tmainGroup = {uid('group', 'root')};
\t\t\tproductRefGroup = {uid('group', 'products')} /* Products */;
\t\t\tprojectDirPath = "";
\t\t\tprojectRoot = "";
\t\t\ttargets = (
\t\t\t\t{uid('target')} /* {NAME} */,
\t\t\t);
\t\t}};""")
w("/* End PBXProject section */\n")

w("/* Begin PBXResourcesBuildPhase section */")
w(f"\t\t{uid('phase', 'resources')} /* Resources */ = {{\n\t\t\tisa = PBXResourcesBuildPhase;\n\t\t\tbuildActionMask = 2147483647;\n\t\t\tfiles = (\n\t\t\t\t{uid('build', 'assets')} /* Assets.xcassets in Resources */,\n\t\t\t\t{uid('build', 'privacy')} /* PrivacyInfo.xcprivacy in Resources */,\n\t\t\t);\n\t\t\trunOnlyForDeploymentPostprocessing = 0;\n\t\t}};")
w("/* End PBXResourcesBuildPhase section */\n")

w("/* Begin PBXSourcesBuildPhase section */")
files = "".join(f"\t\t\t\t{uid('build', g, f)} /* {f} in Sources */,\n" for g, f in sources)
w(f"\t\t{uid('phase', 'sources')} /* Sources */ = {{\n\t\t\tisa = PBXSourcesBuildPhase;\n\t\t\tbuildActionMask = 2147483647;\n\t\t\tfiles = (\n{files}\t\t\t);\n\t\t\trunOnlyForDeploymentPostprocessing = 0;\n\t\t}};")
w("/* End PBXSourcesBuildPhase section */\n")


def settings(d):
    return "".join(f"\t\t\t\t{k} = {v};\n" for k, v in sorted(d.items()))


common = {
    "ALWAYS_SEARCH_USER_PATHS": "NO",
    "CLANG_ENABLE_MODULES": "YES",
    "CLANG_ENABLE_OBJC_ARC": "YES",
    "COPY_PHASE_STRIP": "NO",
    "ENABLE_STRICT_OBJC_MSGSEND": "YES",
    "ENABLE_USER_SCRIPT_SANDBOXING": "YES",
    "GCC_NO_COMMON_BLOCKS": "YES",
    "IPHONEOS_DEPLOYMENT_TARGET": "15.0",
    "SDKROOT": "iphoneos",
    "SWIFT_VERSION": "5.0",
}
debug = dict(common, DEBUG_INFORMATION_FORMAT="dwarf", ENABLE_TESTABILITY="YES", GCC_OPTIMIZATION_LEVEL="0", ONLY_ACTIVE_ARCH="YES",
             SWIFT_ACTIVE_COMPILATION_CONDITIONS="DEBUG", SWIFT_OPTIMIZATION_LEVEL='"-Onone"')
release = dict(common, DEBUG_INFORMATION_FORMAT='"dwarf-with-dsym"', ENABLE_NS_ASSERTIONS="NO", SWIFT_COMPILATION_MODE="wholemodule",
               SWIFT_OPTIMIZATION_LEVEL='"-O"', VALIDATE_PRODUCT="YES")
target = {
    "ASSETCATALOG_COMPILER_APPICON_NAME": "AppIcon",
    "CODE_SIGN_STYLE": "Automatic",
    "CURRENT_PROJECT_VERSION": "1",
    "GENERATE_INFOPLIST_FILE": "NO",
    "INFOPLIST_FILE": "App/Info.plist",
    "LD_RUNPATH_SEARCH_PATHS": '"$(inherited) @executable_path/Frameworks"',
    "MARKETING_VERSION": "0.1",
    "PRODUCT_BUNDLE_IDENTIFIER": BUNDLE,
    "PRODUCT_NAME": '"$(TARGET_NAME)"',
    "SWIFT_EMIT_LOC_STRINGS": "NO",
    "TARGETED_DEVICE_FAMILY": '"1,2"',
}

w("/* Begin XCBuildConfiguration section */")
for owner, conf, d in [("project", "Debug", debug), ("project", "Release", release), ("target", "Debug", target), ("target", "Release", target)]:
    w(f"\t\t{uid('config', owner, conf)} /* {conf} */ = {{\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {{\n{settings(d)}\t\t\t}};\n\t\t\tname = {conf};\n\t\t}};")
w("/* End XCBuildConfiguration section */\n")

w("/* Begin XCConfigurationList section */")
for owner, kind in [("project", "PBXProject"), ("target", "PBXNativeTarget")]:
    w(f"""\t\t{uid('configs', owner)} /* Build configuration list for {kind} "{NAME}" */ = {{
\t\t\tisa = XCConfigurationList;
\t\t\tbuildConfigurations = (
\t\t\t\t{uid('config', owner, 'Debug')} /* Debug */,
\t\t\t\t{uid('config', owner, 'Release')} /* Release */,
\t\t\t);
\t\t\tdefaultConfigurationIsVisible = 0;
\t\t\tdefaultConfigurationName = Release;
\t\t}};""")
w("/* End XCConfigurationList section */")
w(f"\t}};\n\trootObject = {uid('project')} /* Project object */;\n}}")

proj = os.path.join(ROOT, f"{NAME}.xcodeproj")
os.makedirs(os.path.join(proj, "xcshareddata", "xcschemes"), exist_ok=True)
with open(os.path.join(proj, "project.pbxproj"), "w") as f:
    f.write("\n".join(o) + "\n")

ref = f"""<BuildableReference
               BuildableIdentifier = "primary"
               BlueprintIdentifier = "{uid('target')}"
               BuildableName = "{NAME}.app"
               BlueprintName = "{NAME}"
               ReferencedContainer = "container:{NAME}.xcodeproj">
            </BuildableReference>"""
scheme = f"""<?xml version="1.0" encoding="UTF-8"?>
<Scheme
   LastUpgradeVersion = "1500"
   version = "1.7">
   <BuildAction
      parallelizeBuildables = "YES"
      buildImplicitDependencies = "YES">
      <BuildActionEntries>
         <BuildActionEntry
            buildForTesting = "YES"
            buildForRunning = "YES"
            buildForProfiling = "YES"
            buildForArchiving = "YES"
            buildForAnalyzing = "YES">
            {ref}
         </BuildActionEntry>
      </BuildActionEntries>
   </BuildAction>
   <TestAction
      buildConfiguration = "Debug"
      selectedDebuggerIdentifier = "Xcode.DebuggerFoundation.Debugger.LLDB"
      selectedLauncherIdentifier = "Xcode.DebuggerFoundation.Launcher.LLDB"
      shouldUseLaunchSchemeArgsEnv = "YES">
   </TestAction>
   <LaunchAction
      buildConfiguration = "Debug"
      selectedDebuggerIdentifier = "Xcode.DebuggerFoundation.Debugger.LLDB"
      selectedLauncherIdentifier = "Xcode.DebuggerFoundation.Launcher.LLDB"
      launchStyle = "0"
      useCustomWorkingDirectory = "NO"
      ignoresPersistentStateOnLaunch = "NO"
      debugDocumentVersioning = "YES"
      debugServiceExtension = "internal"
      allowLocationSimulation = "YES">
      <BuildableProductRunnable
         runnableDebuggingMode = "0">
         {ref}
      </BuildableProductRunnable>
   </LaunchAction>
   <ProfileAction
      buildConfiguration = "Release"
      shouldUseLaunchSchemeArgsEnv = "YES"
      savedToolIdentifier = ""
      useCustomWorkingDirectory = "NO"
      debugDocumentVersioning = "YES">
      <BuildableProductRunnable
         runnableDebuggingMode = "0">
         {ref}
      </BuildableProductRunnable>
   </ProfileAction>
   <AnalyzeAction
      buildConfiguration = "Debug">
   </AnalyzeAction>
   <ArchiveAction
      buildConfiguration = "Release"
      revealArchiveInOrganizer = "YES">
   </ArchiveAction>
</Scheme>
"""
with open(os.path.join(proj, "xcshareddata", "xcschemes", f"{NAME}.xcscheme"), "w") as f:
    f.write(scheme)
print(f"{NAME}.xcodeproj：ソース {len(sources)} 個")
