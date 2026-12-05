# 依赖与第三方声明

本仓库分发项目源码、接入模板和锁文件。客户端、模型和第三方 npm 包由使用者另行安装。下表覆盖锁文件中的外部包及精确版本，包含其他平台的可选构建依赖。Windows 已安装的包以包内元数据为据，其余使用 npm 同版本元数据，并比对归档完整性字段。许可证列保留发布者的声明。

生产依赖的上游版权与许可正文见 [运行依赖声明](RUNTIME-NOTICES.txt)。如再分发编译后的前端、依赖或桌面安装包，请随分发物保留实际包含的第三方声明；构建工具内嵌组件另以上游发行包所附文件为准。

| 包与版本 | 上游声明 | 用途 | 核对来源 |
| --- | --- | --- | --- |
| [@babel/code-frame@7.29.7](https://registry.npmjs.org/@babel%2Fcode-frame/7.29.7) | MIT | 构建、测试或可选平台 | 安装包 |
| [@babel/compat-data@7.29.7](https://registry.npmjs.org/@babel%2Fcompat-data/7.29.7) | MIT | 构建、测试或可选平台 | 安装包 |
| [@babel/core@7.29.13](https://registry.npmjs.org/@babel%2Fcore/7.29.13) | MIT | 构建、测试或可选平台 | 安装包 |
| [@babel/generator@7.29.14](https://registry.npmjs.org/@babel%2Fgenerator/7.29.14) | MIT | 构建、测试或可选平台 | 安装包 |
| [@babel/helper-compilation-targets@7.29.13](https://registry.npmjs.org/@babel%2Fhelper-compilation-targets/7.29.13) | MIT | 构建、测试或可选平台 | 安装包 |
| [@babel/helper-globals@7.29.7](https://registry.npmjs.org/@babel%2Fhelper-globals/7.29.7) | MIT | 构建、测试或可选平台 | 安装包 |
| [@babel/helper-module-imports@7.29.7](https://registry.npmjs.org/@babel%2Fhelper-module-imports/7.29.7) | MIT | 构建、测试或可选平台 | 安装包 |
| [@babel/helper-module-transforms@7.29.14](https://registry.npmjs.org/@babel%2Fhelper-module-transforms/7.29.14) | MIT | 构建、测试或可选平台 | 安装包 |
| [@babel/helper-plugin-utils@7.29.7](https://registry.npmjs.org/@babel%2Fhelper-plugin-utils/7.29.7) | MIT | 构建、测试或可选平台 | 安装包 |
| [@babel/helper-string-parser@7.29.14](https://registry.npmjs.org/@babel%2Fhelper-string-parser/7.29.14) | MIT | 构建、测试或可选平台 | 安装包 |
| [@babel/helper-validator-identifier@7.29.7](https://registry.npmjs.org/@babel%2Fhelper-validator-identifier/7.29.7) | MIT | 构建、测试或可选平台 | 安装包 |
| [@babel/helper-validator-option@7.29.7](https://registry.npmjs.org/@babel%2Fhelper-validator-option/7.29.7) | MIT | 构建、测试或可选平台 | 安装包 |
| [@babel/helpers@7.29.14](https://registry.npmjs.org/@babel%2Fhelpers/7.29.14) | MIT | 构建、测试或可选平台 | 安装包 |
| [@babel/parser@7.29.14](https://registry.npmjs.org/@babel%2Fparser/7.29.14) | MIT | 构建、测试或可选平台 | 安装包 |
| [@babel/plugin-transform-react-jsx-self@7.29.7](https://registry.npmjs.org/@babel%2Fplugin-transform-react-jsx-self/7.29.7) | MIT | 构建、测试或可选平台 | 安装包 |
| [@babel/plugin-transform-react-jsx-source@7.29.7](https://registry.npmjs.org/@babel%2Fplugin-transform-react-jsx-source/7.29.7) | MIT | 构建、测试或可选平台 | 安装包 |
| [@babel/template@7.29.7](https://registry.npmjs.org/@babel%2Ftemplate/7.29.7) | MIT | 构建、测试或可选平台 | 安装包 |
| [@babel/traverse@7.29.14](https://registry.npmjs.org/@babel%2Ftraverse/7.29.14) | MIT | 构建、测试或可选平台 | 安装包 |
| [@babel/types@7.29.14](https://registry.npmjs.org/@babel%2Ftypes/7.29.14) | MIT | 构建、测试或可选平台 | 安装包 |
| [@esbuild/aix-ppc64@0.25.0](https://registry.npmjs.org/@esbuild%2Faix-ppc64/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/aix-ppc64@0.28.2](https://registry.npmjs.org/@esbuild%2Faix-ppc64/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/android-arm64@0.25.0](https://registry.npmjs.org/@esbuild%2Fandroid-arm64/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/android-arm64@0.28.2](https://registry.npmjs.org/@esbuild%2Fandroid-arm64/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/android-arm@0.25.0](https://registry.npmjs.org/@esbuild%2Fandroid-arm/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/android-arm@0.28.2](https://registry.npmjs.org/@esbuild%2Fandroid-arm/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/android-x64@0.25.0](https://registry.npmjs.org/@esbuild%2Fandroid-x64/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/android-x64@0.28.2](https://registry.npmjs.org/@esbuild%2Fandroid-x64/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/darwin-arm64@0.25.0](https://registry.npmjs.org/@esbuild%2Fdarwin-arm64/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/darwin-arm64@0.28.2](https://registry.npmjs.org/@esbuild%2Fdarwin-arm64/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/darwin-x64@0.25.0](https://registry.npmjs.org/@esbuild%2Fdarwin-x64/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/darwin-x64@0.28.2](https://registry.npmjs.org/@esbuild%2Fdarwin-x64/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/freebsd-arm64@0.25.0](https://registry.npmjs.org/@esbuild%2Ffreebsd-arm64/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/freebsd-arm64@0.28.2](https://registry.npmjs.org/@esbuild%2Ffreebsd-arm64/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/freebsd-x64@0.25.0](https://registry.npmjs.org/@esbuild%2Ffreebsd-x64/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/freebsd-x64@0.28.2](https://registry.npmjs.org/@esbuild%2Ffreebsd-x64/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/linux-arm64@0.25.0](https://registry.npmjs.org/@esbuild%2Flinux-arm64/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/linux-arm64@0.28.2](https://registry.npmjs.org/@esbuild%2Flinux-arm64/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/linux-arm@0.25.0](https://registry.npmjs.org/@esbuild%2Flinux-arm/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/linux-arm@0.28.2](https://registry.npmjs.org/@esbuild%2Flinux-arm/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/linux-ia32@0.25.0](https://registry.npmjs.org/@esbuild%2Flinux-ia32/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/linux-ia32@0.28.2](https://registry.npmjs.org/@esbuild%2Flinux-ia32/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/linux-loong64@0.25.0](https://registry.npmjs.org/@esbuild%2Flinux-loong64/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/linux-loong64@0.28.2](https://registry.npmjs.org/@esbuild%2Flinux-loong64/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/linux-mips64el@0.25.0](https://registry.npmjs.org/@esbuild%2Flinux-mips64el/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/linux-mips64el@0.28.2](https://registry.npmjs.org/@esbuild%2Flinux-mips64el/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/linux-ppc64@0.25.0](https://registry.npmjs.org/@esbuild%2Flinux-ppc64/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/linux-ppc64@0.28.2](https://registry.npmjs.org/@esbuild%2Flinux-ppc64/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/linux-riscv64@0.25.0](https://registry.npmjs.org/@esbuild%2Flinux-riscv64/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/linux-riscv64@0.28.2](https://registry.npmjs.org/@esbuild%2Flinux-riscv64/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/linux-s390x@0.25.0](https://registry.npmjs.org/@esbuild%2Flinux-s390x/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/linux-s390x@0.28.2](https://registry.npmjs.org/@esbuild%2Flinux-s390x/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/linux-x64@0.25.0](https://registry.npmjs.org/@esbuild%2Flinux-x64/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/linux-x64@0.28.2](https://registry.npmjs.org/@esbuild%2Flinux-x64/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/netbsd-arm64@0.25.0](https://registry.npmjs.org/@esbuild%2Fnetbsd-arm64/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/netbsd-arm64@0.28.2](https://registry.npmjs.org/@esbuild%2Fnetbsd-arm64/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/netbsd-x64@0.25.0](https://registry.npmjs.org/@esbuild%2Fnetbsd-x64/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/netbsd-x64@0.28.2](https://registry.npmjs.org/@esbuild%2Fnetbsd-x64/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/openbsd-arm64@0.25.0](https://registry.npmjs.org/@esbuild%2Fopenbsd-arm64/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/openbsd-arm64@0.28.2](https://registry.npmjs.org/@esbuild%2Fopenbsd-arm64/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/openbsd-x64@0.25.0](https://registry.npmjs.org/@esbuild%2Fopenbsd-x64/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/openbsd-x64@0.28.2](https://registry.npmjs.org/@esbuild%2Fopenbsd-x64/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/openharmony-arm64@0.28.2](https://registry.npmjs.org/@esbuild%2Fopenharmony-arm64/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/sunos-x64@0.25.0](https://registry.npmjs.org/@esbuild%2Fsunos-x64/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/sunos-x64@0.28.2](https://registry.npmjs.org/@esbuild%2Fsunos-x64/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/win32-arm64@0.25.0](https://registry.npmjs.org/@esbuild%2Fwin32-arm64/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/win32-arm64@0.28.2](https://registry.npmjs.org/@esbuild%2Fwin32-arm64/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/win32-ia32@0.25.0](https://registry.npmjs.org/@esbuild%2Fwin32-ia32/0.25.0) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/win32-ia32@0.28.2](https://registry.npmjs.org/@esbuild%2Fwin32-ia32/0.28.2) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@esbuild/win32-x64@0.25.0](https://registry.npmjs.org/@esbuild%2Fwin32-x64/0.25.0) | MIT | 构建、测试或可选平台 | 安装包 |
| [@esbuild/win32-x64@0.28.2](https://registry.npmjs.org/@esbuild%2Fwin32-x64/0.28.2) | MIT | 构建、测试或可选平台 | 安装包 |
| [@jridgewell/gen-mapping@0.3.12](https://registry.npmjs.org/@jridgewell%2Fgen-mapping/0.3.12) | MIT | 构建、测试或可选平台 | 安装包 |
| [@jridgewell/gen-mapping@0.3.5](https://registry.npmjs.org/@jridgewell%2Fgen-mapping/0.3.5) | MIT | 构建、测试或可选平台 | 安装包 |
| [@jridgewell/remapping@2.3.5](https://registry.npmjs.org/@jridgewell%2Fremapping/2.3.5) | MIT | 构建、测试或可选平台 | 安装包 |
| [@jridgewell/resolve-uri@3.1.3](https://registry.npmjs.org/@jridgewell%2Fresolve-uri/3.1.3) | MIT | 构建、测试或可选平台 | 安装包 |
| [@jridgewell/set-array@1.2.1](https://registry.npmjs.org/@jridgewell%2Fset-array/1.2.1) | MIT | 构建、测试或可选平台 | 安装包 |
| [@jridgewell/sourcemap-codec@1.6.0](https://registry.npmjs.org/@jridgewell%2Fsourcemap-codec/1.6.0) | MIT | 构建、测试或可选平台 | 安装包 |
| [@jridgewell/trace-mapping@0.3.31](https://registry.npmjs.org/@jridgewell%2Ftrace-mapping/0.3.31) | MIT | 构建、测试或可选平台 | 安装包 |
| [@rollup/rollup-android-arm-eabi@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-android-arm-eabi/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-android-arm64@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-android-arm64/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-android-x64@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-android-x64/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-darwin-arm64@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-darwin-arm64/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-darwin-x64@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-darwin-x64/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-freebsd-arm64@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-freebsd-arm64/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-freebsd-x64@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-freebsd-x64/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-linux-arm-gnueabihf@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-linux-arm-gnueabihf/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-linux-arm-musleabihf@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-linux-arm-musleabihf/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-linux-arm64-gnu@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-linux-arm64-gnu/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-linux-arm64-musl@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-linux-arm64-musl/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-linux-loong64-gnu@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-linux-loong64-gnu/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-linux-loong64-musl@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-linux-loong64-musl/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-linux-ppc64-gnu@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-linux-ppc64-gnu/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-linux-ppc64-musl@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-linux-ppc64-musl/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-linux-riscv64-gnu@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-linux-riscv64-gnu/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-linux-riscv64-musl@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-linux-riscv64-musl/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-linux-s390x-gnu@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-linux-s390x-gnu/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-linux-x64-gnu@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-linux-x64-gnu/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-linux-x64-musl@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-linux-x64-musl/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-openbsd-x64@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-openbsd-x64/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-openharmony-arm64@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-openharmony-arm64/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-win32-arm64-msvc@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-win32-arm64-msvc/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-win32-ia32-msvc@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-win32-ia32-msvc/4.68.7) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@rollup/rollup-win32-x64-gnu@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-win32-x64-gnu/4.68.7) | MIT | 构建、测试或可选平台 | 安装包 |
| [@rollup/rollup-win32-x64-msvc@4.68.7](https://registry.npmjs.org/@rollup%2Frollup-win32-x64-msvc/4.68.7) | MIT | 构建、测试或可选平台 | 安装包 |
| [@tailwindcss/node@4.3.5](https://registry.npmjs.org/@tailwindcss%2Fnode/4.3.5) | MIT | 构建、测试或可选平台 | 安装包 |
| [@tailwindcss/oxide-android-arm64@4.3.5](https://registry.npmjs.org/@tailwindcss%2Foxide-android-arm64/4.3.5) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@tailwindcss/oxide-darwin-arm64@4.3.5](https://registry.npmjs.org/@tailwindcss%2Foxide-darwin-arm64/4.3.5) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@tailwindcss/oxide-darwin-x64@4.3.5](https://registry.npmjs.org/@tailwindcss%2Foxide-darwin-x64/4.3.5) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@tailwindcss/oxide-freebsd-x64@4.3.5](https://registry.npmjs.org/@tailwindcss%2Foxide-freebsd-x64/4.3.5) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@tailwindcss/oxide-linux-arm-gnueabihf@4.3.5](https://registry.npmjs.org/@tailwindcss%2Foxide-linux-arm-gnueabihf/4.3.5) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@tailwindcss/oxide-linux-arm64-gnu@4.3.5](https://registry.npmjs.org/@tailwindcss%2Foxide-linux-arm64-gnu/4.3.5) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@tailwindcss/oxide-linux-arm64-musl@4.3.5](https://registry.npmjs.org/@tailwindcss%2Foxide-linux-arm64-musl/4.3.5) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@tailwindcss/oxide-linux-x64-gnu@4.3.5](https://registry.npmjs.org/@tailwindcss%2Foxide-linux-x64-gnu/4.3.5) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@tailwindcss/oxide-linux-x64-musl@4.3.5](https://registry.npmjs.org/@tailwindcss%2Foxide-linux-x64-musl/4.3.5) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@tailwindcss/oxide-wasm32-wasi@4.3.5](https://registry.npmjs.org/@tailwindcss%2Foxide-wasm32-wasi/4.3.5) | MIT | 构建、测试或可选平台 | 安装包 |
| [@tailwindcss/oxide-win32-arm64-msvc@4.3.5](https://registry.npmjs.org/@tailwindcss%2Foxide-win32-arm64-msvc/4.3.5) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [@tailwindcss/oxide-win32-x64-msvc@4.3.5](https://registry.npmjs.org/@tailwindcss%2Foxide-win32-x64-msvc/4.3.5) | MIT | 构建、测试或可选平台 | 安装包 |
| [@tailwindcss/oxide@4.3.5](https://registry.npmjs.org/@tailwindcss%2Foxide/4.3.5) | MIT | 构建、测试或可选平台 | 安装包 |
| [@tailwindcss/vite@4.3.5](https://registry.npmjs.org/@tailwindcss%2Fvite/4.3.5) | MIT | 构建、测试或可选平台 | 安装包 |
| [@types/babel__core@7.20.5](https://registry.npmjs.org/@types%2Fbabel__core/7.20.5) | MIT | 构建、测试或可选平台 | 安装包 |
| [@types/babel__generator@7.27.0](https://registry.npmjs.org/@types%2Fbabel__generator/7.27.0) | MIT | 构建、测试或可选平台 | 安装包 |
| [@types/babel__template@7.4.4](https://registry.npmjs.org/@types%2Fbabel__template/7.4.4) | MIT | 构建、测试或可选平台 | 安装包 |
| [@types/babel__traverse@7.28.0](https://registry.npmjs.org/@types%2Fbabel__traverse/7.28.0) | MIT | 构建、测试或可选平台 | 安装包 |
| [@types/estree@1.0.10](https://registry.npmjs.org/@types%2Festree/1.0.10) | MIT | 构建、测试或可选平台 | 安装包 |
| [@types/node@22.20.5](https://registry.npmjs.org/@types%2Fnode/22.20.5) | MIT | 构建、测试或可选平台 | 安装包 |
| [@types/react-dom@19.3.0](https://registry.npmjs.org/@types%2Freact-dom/19.3.0) | MIT | 构建、测试或可选平台 | 安装包 |
| [@types/react@19.3.0](https://registry.npmjs.org/@types%2Freact/19.3.0) | MIT | 运行 | 安装包 |
| [@types/ws@8.18.2](https://registry.npmjs.org/@types%2Fws/8.18.2) | MIT | 构建、测试或可选平台 | 安装包 |
| [@vitejs/plugin-react@4.3.4](https://registry.npmjs.org/@vitejs%2Fplugin-react/4.3.4) | MIT | 构建、测试或可选平台 | 安装包 |
| [baseline-browser-mapping@2.11.38](https://registry.npmjs.org/baseline-browser-mapping/2.11.38) | Apache-2.0 | 构建、测试或可选平台 | 安装包 |
| [browserslist@4.29.6](https://registry.npmjs.org/browserslist/4.29.6) | MIT | 构建、测试或可选平台 | 安装包 |
| [caniuse-lite@1.0.30001826](https://registry.npmjs.org/caniuse-lite/1.0.30001826) | CC-BY-4.0 | 构建、测试或可选平台 | 安装包 |
| [convert-source-map@2.0.0](https://registry.npmjs.org/convert-source-map/2.0.0) | MIT | 构建、测试或可选平台 | 安装包 |
| [csstype@3.2.4](https://registry.npmjs.org/csstype/3.2.4) | MIT | 运行 | 安装包 |
| [debug@4.4.3](https://registry.npmjs.org/debug/4.4.3) | MIT | 构建、测试或可选平台 | 安装包 |
| [detect-libc@2.1.2](https://registry.npmjs.org/detect-libc/2.1.2) | Apache-2.0 | 构建、测试或可选平台 | 安装包 |
| [dockview-core@4.13.1](https://registry.npmjs.org/dockview-core/4.13.1) | MIT | 运行 | 安装包 |
| [dockview@4.13.1](https://registry.npmjs.org/dockview/4.13.1) | MIT | 运行 | 安装包 |
| [electron-to-chromium@1.5.491](https://registry.npmjs.org/electron-to-chromium/1.5.491) | ISC | 构建、测试或可选平台 | 安装包 |
| [enhanced-resolve@5.27.0](https://registry.npmjs.org/enhanced-resolve/5.27.0) | MIT | 构建、测试或可选平台 | 安装包 |
| [esbuild@0.25.0](https://registry.npmjs.org/esbuild/0.25.0) | MIT | 构建、测试或可选平台 | 安装包 |
| [esbuild@0.28.2](https://registry.npmjs.org/esbuild/0.28.2) | MIT | 构建、测试或可选平台 | 安装包 |
| [escalade@3.2.0](https://registry.npmjs.org/escalade/3.2.0) | MIT | 构建、测试或可选平台 | 安装包 |
| [fdir@6.5.0](https://registry.npmjs.org/fdir/6.5.0) | MIT | 构建、测试或可选平台 | 安装包 |
| [fsevents@2.3.3](https://registry.npmjs.org/fsevents/2.3.3) | MIT | 构建、测试或可选平台 | npm 元数据 |
| [gensync@1.0.0-beta.2](https://registry.npmjs.org/gensync/1.0.0-beta.2) | MIT | 构建、测试或可选平台 | 安装包 |
| [graceful-fs@4.2.12](https://registry.npmjs.org/graceful-fs/4.2.12) | BlueOak-1.0.0 | 构建、测试或可选平台 | 安装包 |
| [jiti@2.7.0](https://registry.npmjs.org/jiti/2.7.0) | MIT | 构建、测试或可选平台 | 安装包 |
| [js-tokens@4.0.0](https://registry.npmjs.org/js-tokens/4.0.0) | MIT | 构建、测试或可选平台 | 安装包 |
| [jsesc@3.1.0](https://registry.npmjs.org/jsesc/3.1.0) | MIT | 构建、测试或可选平台 | 安装包 |
| [json5@2.2.3](https://registry.npmjs.org/json5/2.2.3) | MIT | 构建、测试或可选平台 | 安装包 |
| [lightningcss-android-arm64@1.33.0](https://registry.npmjs.org/lightningcss-android-arm64/1.33.0) | MPL-2.0 | 构建、测试或可选平台 | npm 元数据 |
| [lightningcss-darwin-arm64@1.33.0](https://registry.npmjs.org/lightningcss-darwin-arm64/1.33.0) | MPL-2.0 | 构建、测试或可选平台 | npm 元数据 |
| [lightningcss-darwin-x64@1.33.0](https://registry.npmjs.org/lightningcss-darwin-x64/1.33.0) | MPL-2.0 | 构建、测试或可选平台 | npm 元数据 |
| [lightningcss-freebsd-x64@1.33.0](https://registry.npmjs.org/lightningcss-freebsd-x64/1.33.0) | MPL-2.0 | 构建、测试或可选平台 | npm 元数据 |
| [lightningcss-linux-arm-gnueabihf@1.33.0](https://registry.npmjs.org/lightningcss-linux-arm-gnueabihf/1.33.0) | MPL-2.0 | 构建、测试或可选平台 | npm 元数据 |
| [lightningcss-linux-arm64-gnu@1.33.0](https://registry.npmjs.org/lightningcss-linux-arm64-gnu/1.33.0) | MPL-2.0 | 构建、测试或可选平台 | npm 元数据 |
| [lightningcss-linux-arm64-musl@1.33.0](https://registry.npmjs.org/lightningcss-linux-arm64-musl/1.33.0) | MPL-2.0 | 构建、测试或可选平台 | npm 元数据 |
| [lightningcss-linux-x64-gnu@1.33.0](https://registry.npmjs.org/lightningcss-linux-x64-gnu/1.33.0) | MPL-2.0 | 构建、测试或可选平台 | npm 元数据 |
| [lightningcss-linux-x64-musl@1.33.0](https://registry.npmjs.org/lightningcss-linux-x64-musl/1.33.0) | MPL-2.0 | 构建、测试或可选平台 | npm 元数据 |
| [lightningcss-win32-arm64-msvc@1.33.0](https://registry.npmjs.org/lightningcss-win32-arm64-msvc/1.33.0) | MPL-2.0 | 构建、测试或可选平台 | npm 元数据 |
| [lightningcss-win32-x64-msvc@1.33.0](https://registry.npmjs.org/lightningcss-win32-x64-msvc/1.33.0) | MPL-2.0 | 构建、测试或可选平台 | 安装包 |
| [lightningcss@1.33.0](https://registry.npmjs.org/lightningcss/1.33.0) | MPL-2.0 | 构建、测试或可选平台 | 安装包 |
| [lru-cache@5.1.1](https://registry.npmjs.org/lru-cache/5.1.1) | ISC | 构建、测试或可选平台 | 安装包 |
| [lucide-react@0.487.0](https://registry.npmjs.org/lucide-react/0.487.0) | ISC | 运行 | 安装包 |
| [magic-string@1.4.5](https://registry.npmjs.org/magic-string/1.4.5) | MIT | 构建、测试或可选平台 | 安装包 |
| [ms@2.1.3](https://registry.npmjs.org/ms/2.1.3) | MIT | 构建、测试或可选平台 | 安装包 |
| [nanoid@3.3.20](https://registry.npmjs.org/nanoid/3.3.20) | MIT | 构建、测试或可选平台 | 安装包 |
| [node-releases@2.0.65](https://registry.npmjs.org/node-releases/2.0.65) | MIT | 构建、测试或可选平台 | 安装包 |
| [picocolors@1.1.1](https://registry.npmjs.org/picocolors/1.1.1) | ISC | 构建、测试或可选平台 | 安装包 |
| [picomatch@4.0.7](https://registry.npmjs.org/picomatch/4.0.7) | MIT | 构建、测试或可选平台 | 安装包 |
| [postcss@8.5.33](https://registry.npmjs.org/postcss/8.5.33) | MIT | 构建、测试或可选平台 | 安装包 |
| [react-dom@19.3.1](https://registry.npmjs.org/react-dom/19.3.1) | MIT | 运行 | 安装包 |
| [react-refresh@0.14.2](https://registry.npmjs.org/react-refresh/0.14.2) | MIT | 构建、测试或可选平台 | 安装包 |
| [react@19.3.1](https://registry.npmjs.org/react/19.3.1) | MIT | 运行 | 安装包 |
| [rollup@4.68.7](https://registry.npmjs.org/rollup/4.68.7) | MIT | 构建、测试或可选平台 | 安装包 |
| [scheduler@0.28.0](https://registry.npmjs.org/scheduler/0.28.0) | MIT | 运行 | 安装包 |
| [semver@6.3.2](https://registry.npmjs.org/semver/6.3.2) | ISC | 构建、测试或可选平台 | 安装包 |
| [source-map-js@1.2.3](https://registry.npmjs.org/source-map-js/1.2.3) | BSD-3-Clause | 构建、测试或可选平台 | 安装包 |
| [tailwindcss@4.3.5](https://registry.npmjs.org/tailwindcss/4.3.5) | MIT | 构建、测试或可选平台 | 安装包 |
| [tapable@2.3.4](https://registry.npmjs.org/tapable/2.3.4) | MIT | 构建、测试或可选平台 | 安装包 |
| [tinyglobby@0.2.17](https://registry.npmjs.org/tinyglobby/0.2.17) | MIT | 构建、测试或可选平台 | 安装包 |
| [tsx@4.23.15](https://registry.npmjs.org/tsx/4.23.15) | MIT | 构建、测试或可选平台 | 安装包 |
| [typescript@5.8.3](https://registry.npmjs.org/typescript/5.8.3) | Apache-2.0 | 构建、测试或可选平台 | 安装包 |
| [undici-types@6.21.0](https://registry.npmjs.org/undici-types/6.21.0) | MIT | 构建、测试或可选平台 | 安装包 |
| [update-browserslist-db@1.4.0](https://registry.npmjs.org/update-browserslist-db/1.4.0) | MIT | 构建、测试或可选平台 | 安装包 |
| [vite@6.4.6](https://registry.npmjs.org/vite/6.4.6) | MIT | 构建、测试或可选平台 | 安装包 |
| [ws@8.23.0](https://registry.npmjs.org/ws/8.23.0) | MIT | 运行 | 安装包 |
| [yallist@3.1.1](https://registry.npmjs.org/yallist/3.1.1) | ISC | 构建、测试或可选平台 | 安装包 |
| [yaml@2.9.1](https://registry.npmjs.org/yaml/2.9.1) | ISC | 运行 | 安装包 |
| [zod@3.24.4](https://registry.npmjs.org/zod/3.24.4) | MIT | 运行 | 安装包 |
| [zustand@5.1.0](https://registry.npmjs.org/zustand/5.1.0) | MIT | 运行 | 安装包 |
