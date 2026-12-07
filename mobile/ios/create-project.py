"""Generate native Xcode project with no third-party project generator."""
from pathlib import Path
import hashlib

root = Path(__file__).resolve().parent
project = root / "NutType.xcodeproj"
project.mkdir(exist_ok=True)
objects = {}

def ident(name):
    return hashlib.sha256(name.encode()).hexdigest()[:24].upper()

def add(name, value):
    objects[ident(name)] = value
    return ident(name)

def ref(name, kind, location):
    return add(name, f'{{isa = PBXFileReference; lastKnownFileType = {kind}; path = "{location}"; sourceTree = "<group>"; }}')

def builds(prefix, files):
    result = []
    for item in files:
        result.append(add(prefix + item, f'{{isa = PBXBuildFile; fileRef = {ident(item)}; }}'))
    return ", ".join(result)

sources = ["Shared/Shared.swift", "NutType/Noise.swift", "NutType/CloudFlow.swift", "NutType/CloudState.swift", "NutType/Relay.swift", "NutType/Recorder.swift", "NutType/NutTypeApp.swift", "Keyboard/KeyboardViewController.swift"]
extras = ["NutType/Info.plist", "NutType/NutType.entitlements", "Keyboard/Info.plist", "Keyboard/Keyboard.entitlements"]
for source in sources:
    ref(source, "sourcecode.swift", source)
for source in extras:
    ref(source, "text.plist.xml", source)
app_product = add("app-product", '{isa = PBXFileReference; explicitFileType = wrapper.application; path = NutType.app; sourceTree = BUILT_PRODUCTS_DIR; }')
keyboard_product = add("keyboard-product", '{isa = PBXFileReference; explicitFileType = "wrapper.app-extension"; path = NutTypeKeyboard.appex; sourceTree = BUILT_PRODUCTS_DIR; }')
products = add("products", f'{{isa = PBXGroup; name = Products; children = ({app_product}, {keyboard_product}); sourceTree = "<group>"; }}')
group = add("main-group", f'{{isa = PBXGroup; children = ({", ".join(ident(x) for x in sources + extras)}, {products}); sourceTree = "<group>"; }}')
app_sources = add("app-sources", f'{{isa = PBXSourcesBuildPhase; buildActionMask = 2147483647; files = ({builds("app-build-", sources[:-1])}); runOnlyForDeploymentPostprocessing = 0; }}')
keyboard_sources = add("keyboard-sources", f'{{isa = PBXSourcesBuildPhase; buildActionMask = 2147483647; files = ({builds("keyboard-build-", [sources[0], sources[-1]])}); runOnlyForDeploymentPostprocessing = 0; }}')
embed_build = add("embed-keyboard-build", f'{{isa = PBXBuildFile; fileRef = {keyboard_product}; settings = {{ATTRIBUTES = (RemoveHeadersOnCopy); }}; }}')
embed = add("embed-keyboard", f'{{isa = PBXCopyFilesBuildPhase; buildActionMask = 2147483647; dstPath = ""; dstSubfolderSpec = 13; files = ({embed_build}); name = "Embed Keyboard"; runOnlyForDeploymentPostprocessing = 0; }}')
proxy = add("keyboard-proxy", f'{{isa = PBXContainerItemProxy; containerPortal = {ident("project")}; proxyType = 1; remoteGlobalIDString = {ident("keyboard-target")}; remoteInfo = NutTypeKeyboard; }}')
dependency = add("keyboard-dependency", f'{{isa = PBXTargetDependency; target = {ident("keyboard-target")}; targetProxy = {proxy}; }}')

def configs(name, bundle=None, plist=None, entitlements=None, extension=False):
    ids = []
    for configuration in ["Debug", "Release"]:
        common = 'SDKROOT = iphoneos; IPHONEOS_DEPLOYMENT_TARGET = 17.0; SWIFT_VERSION = 5.0; SWIFT_STRICT_CONCURRENCY = minimal; TARGETED_DEVICE_FAMILY = "1,2"; CLANG_ENABLE_MODULES = YES; '
        if bundle:
            common += f'PRODUCT_BUNDLE_IDENTIFIER = {bundle}; PRODUCT_NAME = "$(TARGET_NAME)"; INFOPLIST_FILE = "{plist}"; CODE_SIGN_ENTITLEMENTS = "{entitlements}"; CODE_SIGN_STYLE = Automatic; GENERATE_INFOPLIST_FILE = NO; '
            common += 'LD_RUNPATH_SEARCH_PATHS = "$(inherited) @executable_path/Frameworks @executable_path/../../Frameworks"; '
        if extension:
            common += 'APPLICATION_EXTENSION_API_ONLY = YES; SKIP_INSTALL = YES; '
        common += 'SWIFT_OPTIMIZATION_LEVEL = ' + ('"-Onone"' if configuration == "Debug" else '"-O"') + '; '
        ids.append(add(name + configuration, f'{{isa = XCBuildConfiguration; buildSettings = {{{common}}}; name = {configuration}; }}'))
    return add(name + "config-list", f'{{isa = XCConfigurationList; buildConfigurations = ({", ".join(ids)}); defaultConfigurationIsVisible = 0; defaultConfigurationName = Release; }}')

app_config = configs("app-", "com.squarrel.nuttype", "NutType/Info.plist", "NutType/NutType.entitlements")
keyboard_config = configs("keyboard-", "com.squarrel.nuttype.keyboard", "Keyboard/Info.plist", "Keyboard/Keyboard.entitlements", True)
project_config = configs("project-")
app_target = add("app-target", f'{{isa = PBXNativeTarget; buildConfigurationList = {app_config}; buildPhases = ({app_sources}, {embed}); buildRules = (); dependencies = ({dependency}); name = NutType; productName = NutType; productReference = {app_product}; productType = "com.apple.product-type.application"; }}')
keyboard_target = add("keyboard-target", f'{{isa = PBXNativeTarget; buildConfigurationList = {keyboard_config}; buildPhases = ({keyboard_sources}); buildRules = (); dependencies = (); name = NutTypeKeyboard; productName = NutTypeKeyboard; productReference = {keyboard_product}; productType = "com.apple.product-type.app-extension"; }}')
project_id = add("project", f'{{isa = PBXProject; attributes = {{LastUpgradeCheck = 2600; BuildIndependentTargetsInParallel = YES; }}; buildConfigurationList = {project_config}; compatibilityVersion = "Xcode 14.0"; developmentRegion = en; hasScannedForEncodings = 0; knownRegions = (en, Base); mainGroup = {group}; productRefGroup = {products}; projectDirPath = ""; projectRoot = ""; targets = ({app_target}, {keyboard_target}); }}')
body = '\n'.join(f'\t\t{key} = {value};' for key, value in objects.items())
(project / "project.pbxproj").write_text(f'// !$*UTF8*$!\n{{archiveVersion = 1; classes = {{}}; objectVersion = 56; objects = {{\n{body}\n}}; rootObject = {project_id}; }}\n', encoding="utf-8")
schemes = project / "xcshareddata" / "xcschemes"
schemes.mkdir(parents=True, exist_ok=True)
(schemes / "NutType.xcscheme").write_text(f'''<?xml version="1.0" encoding="UTF-8"?>
<Scheme LastUpgradeVersion="2600" version="1.7"><BuildAction parallelizeBuildables="YES" buildImplicitDependencies="YES"><BuildActionEntries><BuildActionEntry buildForTesting="YES" buildForRunning="YES" buildForProfiling="YES" buildForArchiving="YES" buildForAnalyzing="YES"><BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="{app_target}" BuildableName="NutType.app" BlueprintName="NutType" ReferencedContainer="container:NutType.xcodeproj"/></BuildActionEntry></BuildActionEntries></BuildAction><LaunchAction buildConfiguration="Debug" selectedDebuggerIdentifier="Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier="Xcode.IDEFoundation.Launcher.LLDB" launchStyle="0" useCustomWorkingDirectory="NO" ignoresPersistentStateOnLaunch="NO" debugDocumentVersioning="YES" debugServiceExtension="internal" allowLocationSimulation="YES"><BuildableProductRunnable runnableDebuggingMode="0"><BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="{app_target}" BuildableName="NutType.app" BlueprintName="NutType" ReferencedContainer="container:NutType.xcodeproj"/></BuildableProductRunnable></LaunchAction><ArchiveAction buildConfiguration="Release" revealArchiveInOrganizer="YES"/></Scheme>''', encoding="utf-8")
print("Generated native NutType app and keyboard Xcode targets. Xcode build still required.")
