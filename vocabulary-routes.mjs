export function registerVocabularyRoutes(app, database, learner) {
  app.get('/api/state', async (req, res) => {
    try {
      res.json(await learner.state(req.user))
    } catch (error) {
      console.error(error)
      res.status(500).json({ error: '读取 PostgreSQL 数据失败。' })
    }
  })

  app.put('/api/state', async (req, res) => {
    try {
      res.json(await learner.state(req.user, await database.replaceState(req.body)))
    } catch (error) {
      console.error(error)
      const clientError = ['INVALID_STATE', 'TOO_MANY_UNITS', 'TOO_MANY_WORDS', 'INVALID_UNIT', 'INVALID_WORD'].includes(error.message)
      res.status(clientError ? 400 : 500).json({ error: clientError ? '提交的数据格式无效。' : '写入 PostgreSQL 数据失败。' })
    }
  })

  app.patch('/api/settings', async (req, res) => {
    try {
      res.json({ settings: await learner.settings(req.user,req.body?.settings || req.body) })
    } catch (error) {
      console.error(error)
      res.status(error.message === 'INVALID_STATE' ? 400 : 500).json({ error: '设置保存失败。' })
    }
  })

  app.patch('/api/words/:id', async (req, res) => {
    try {
      res.json({ word: await learner.word(req.user,req.params.id, req.body || {}) })
    } catch (error) {
      if (error.message === 'FORBIDDEN') return res.sendStatus(403)
      if (error.message === 'STALE_REVIEW') return res.status(409).json({ error: '其他设备已更新复习进度，请刷新。' })
      console.error(error)
      if (error.message === 'WORD_NOT_FOUND') return res.status(404).json({ error: '单词不存在。' })
      if (error.message === 'INVALID_WORD') return res.status(400).json({ error: '单词数据无效。' })
      res.status(500).json({ error: '单词保存失败。' })
    }
  })

  app.delete('/api/words/:id', async (req, res) => {
    try {
      await database.deleteWord(req.params.id)
      res.json({ ok: true, id: req.params.id })
    } catch (error) {
      console.error(error)
      res.status(500).json({ error: '单词删除失败。' })
    }
  })
}
