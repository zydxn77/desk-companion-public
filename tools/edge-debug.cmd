@echo off
REM 用日常 Edge profile 启动「带调试端口」的 Edge，给 chrome-devtools MCP 连接。
REM 特点：登录态就是你自己 Edge 的登录态（同一个 User Data）。
REM 前提：运行前必须【完全退出 Edge】（任务管理器里没有 msedge.exe），
REM       否则单实例复用会忽略 --remote-debugging-port，MCP 连不上。
REM 安全：9222 端口开着时，本机任何程序都能读写这个浏览器（含登录 cookie）。
REM       不用的时候关掉 Edge 即可。
start "" "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --remote-debugging-port=9222
