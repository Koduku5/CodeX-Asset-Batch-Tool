import * as React from "react"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

export function GenerationBackendSelector({ backend, onBackendChange, stacked = false }: {
  backend: string
  onBackendChange: (backend: string) => void
  stacked?: boolean
}) {
  const [dialogOpen, setDialogOpen] = React.useState(false)
  const [username, setUsername] = React.useState("")
  const [password, setPassword] = React.useState("")
  const [error, setError] = React.useState("")

  const changeBackend = (nextBackend: string) => {
    if (nextBackend !== "api") return onBackendChange(nextBackend)
    setUsername("")
    setPassword("")
    setError("")
    setDialogOpen(true)
  }
  const confirmAccess = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (username.trim() !== "admin" || password !== "123") {
      setError("账号或密码错误，无法使用 Infinite Canvas API。")
      return
    }
    onBackendChange("api")
    setPassword("")
    setError("")
    setDialogOpen(false)
  }

  return <>
    <div className={stacked ? "generation-config-field" : "flex items-center gap-2"}><Label className="shrink-0 whitespace-nowrap">出图后端</Label><Select value={backend} onValueChange={changeBackend}><SelectTrigger className={stacked ? "w-full" : "w-52"} aria-label="出图后端"><SelectValue /></SelectTrigger><SelectContent tone="command-dark"><SelectItem value="builtin">Codex 内置 ImageGen</SelectItem><SelectItem value="api">Infinite Canvas API</SelectItem></SelectContent></Select></div>
    <Dialog open={dialogOpen} onOpenChange={(open) => { setDialogOpen(open); if (!open) { setPassword(""); setError("") } }}>
      <DialogContent className="sm:max-w-sm">
        <form className="space-y-4" onSubmit={confirmAccess}>
          <DialogHeader><DialogTitle>验证 Infinite Canvas API 使用权限</DialogTitle><DialogDescription>这是软件内的后端使用权限验证，不是 Infinite Canvas 服务账号。</DialogDescription></DialogHeader>
          <div className="space-y-2"><Label htmlFor="api-access-username">账号</Label><Input id="api-access-username" autoComplete="username" autoFocus value={username} onChange={(event) => { setUsername(event.target.value); setError("") }} aria-invalid={Boolean(error)} aria-describedby={error ? "api-access-error" : undefined} /></div>
          <div className="space-y-2"><Label htmlFor="api-access-password">密码</Label><Input id="api-access-password" type="password" autoComplete="current-password" value={password} onChange={(event) => { setPassword(event.target.value); setError("") }} aria-invalid={Boolean(error)} aria-describedby={error ? "api-access-error" : undefined} /></div>
          {error && <p id="api-access-error" role="alert" className="text-xs text-destructive">{error}</p>}
          <DialogFooter><Button type="button" variant="outline" onClick={() => setDialogOpen(false)}>取消</Button><Button type="submit">验证并使用</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  </>
}
